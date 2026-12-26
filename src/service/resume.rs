use super::*;
impl Service {
    pub(super) fn resume(&self, input: ContextResumeInput) -> Result<Value> {
        util::validate_budget(input.byte_budget)?;
        if input.view == ResumeView::Compact && input.cursor.is_some() {
            return Err(DomainError::invalid("compact 视图不支持固定正文分页"));
        }
        let cursor = input
            .cursor
            .as_ref()
            .map(|c| util::decode_cursor(c))
            .transpose()?;
        let mut conn = self.store.connect_query()?;
        let tx = conn.transaction()?;
        let a = self.access(&tx, &input.context_id.0, false)?;
        let t = task(&tx, &a.project, &input.task_id.0)?;
        let checkpoint = input
            .checkpoint_id
            .as_ref()
            .map(|x| x.0.clone())
            .or_else(|| {
                cursor
                    .as_ref()
                    .and_then(|c| c["checkpoint"].as_str().map(str::to_owned))
            })
            .or_else(|| t["latest_checkpoint_id"].as_str().map(str::to_owned))
            .ok_or_else(|| DomainError::new(ErrorCode::NotFound, "任务尚未保存检查点"))?;
        let (seq,revision,owner,epoch,raw,service_raw):(i64,i64,Option<String>,i64,String,String)=tx.query_row("SELECT sequence,task_revision,owner_workflow_id,ownership_epoch,snapshot_json,service_observation_json FROM checkpoints WHERE project_id=?1 AND task_id=?2 AND id=?3",params![a.project,input.task_id.0,checkpoint],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?,r.get(5)?))).optional()?.ok_or_else(||DomainError::new(ErrorCode::NotFound,"该任务没有选定检查点"))?;
        let snapshot: CheckpointSnapshot = serde_json::from_str(&raw)?;
        let service_workspace_observation: WorkspaceObservation =
            serde_json::from_str(&service_raw)?;
        let mut baseline = service_workspace_observation.clone();
        if matches!(snapshot.workspace.head, Observed::Known { .. }) {
            baseline.head = snapshot.workspace.head.clone();
        }
        if matches!(snapshot.workspace.branch, Observed::Known { .. }) {
            baseline.branch = snapshot.workspace.branch.clone();
        }
        for (saved, reported) in baseline
            .related_files
            .iter_mut()
            .zip(&snapshot.workspace.related_files)
        {
            if matches!(reported.sha256, Observed::Known { .. }) {
                saved.sha256 = reported.sha256.clone();
            }
        }
        let mut delta = Vec::new();
        let (knowledge_refs, fixed_knowledge) =
            pinned_knowledge(&tx, &a.project, &checkpoint, &mut delta)?;
        let (evidence_refs, fixed_evidence) =
            pinned_evidence(&tx, &a.project, &checkpoint, &mut delta)?;
        let page_signature = util::hash(util::canonical(&json!({
            "project":a.project,"task":input.task_id,"checkpoint":checkpoint,"view":input.view,
            "knowledge":fixed_knowledge.iter().map(|r| (&r.knowledge_id,&r.revision)).collect::<Vec<_>>(),
            "evidence":fixed_evidence.iter().map(|r| (&r.evidence_id,&r.source_revision)).collect::<Vec<_>>()
        }))?);
        let offset = if let Some(c) = &cursor {
            if c["filter"].as_str() != Some(&page_signature)
                || c["checkpoint"].as_str() != Some(checkpoint.as_str())
            {
                return Err(DomainError::invalid(
                    "恢复 cursor 不匹配或固定正文可用性已变化，请刷新恢复",
                ));
            }
            c["offset"]
                .as_u64()
                .filter(|n| *n <= 2000)
                .ok_or_else(|| DomainError::invalid("恢复 cursor 位置无效"))? as usize
        } else {
            0
        };
        if t["owner_workflow_id"] != json!(owner) || t["ownership_epoch"].as_i64() != Some(epoch) {
            delta.push(change(
                DeltaKind::OwnershipChanged,
                &input.task_id.0,
                Some(revision),
                t["revision"].as_i64(),
                "当前任务所有者/epoch 与检查点不同；读取不会取得写权",
            ));
        } else if t["revision"].as_i64() != Some(revision) {
            delta.push(change(
                DeltaKind::Changed,
                &input.task_id.0,
                Some(revision),
                t["revision"].as_i64(),
                "当前任务已在选定检查点之后更新",
            ));
        }
        let saved_root = tx
            .query_row(
                "SELECT root FROM workspaces WHERE project_id=?1 AND id=?2",
                params![a.project, snapshot.workspace.workspace_id.0],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        let current_task = CurrentTask {
            task_id: input.task_id.clone(),
            revision: Revision(t["revision"].as_i64().unwrap()),
            ownership_epoch: Revision(t["ownership_epoch"].as_i64().unwrap()),
            owner_workflow_id: t["owner_workflow_id"]
                .as_str()
                .map(|s| Identifier(s.into())),
            status: serde_json::from_value(t["status"].clone())?,
        };
        tx.commit()?;
        let current_observation = if let Some(root) = saved_root {
            match crate::project::observe(&root, service_workspace_observation.clone()) {
                Ok(observed) => {
                    if util::json(&observed.head)? != util::json(&baseline.head)?
                        || util::json(&observed.branch)? != util::json(&baseline.branch)?
                    {
                        delta.push(change(
                            DeltaKind::Changed,
                            &snapshot.workspace.workspace_id.0,
                            None,
                            None,
                            "Git HEAD 或分支与保存时不同",
                        ));
                    }
                    for (old, current) in baseline.related_files.iter().zip(&observed.related_files)
                    {
                        if matches!(current.sha256, Observed::Unknown { .. })
                            || util::json(&old.sha256)? != util::json(&current.sha256)?
                        {
                            delta.push(change(
                                if matches!(current.sha256, Observed::Unknown { .. }) {
                                    DeltaKind::Unknown
                                } else {
                                    DeltaKind::Changed
                                },
                                &format!("file:{}", util::hash(&old.path.0)),
                                None,
                                None,
                                &format!("相关文件变化或不可读：{}", old.path.0),
                            ));
                        }
                    }
                    Observed::Known { value: observed }
                }
                Err(e) => {
                    delta.push(change(
                        DeltaKind::Unknown,
                        &snapshot.workspace.workspace_id.0,
                        None,
                        None,
                        "保存工作区当前无法观测",
                    ));
                    Observed::Unknown { reason: e.message }
                }
            }
        } else {
            delta.push(change(
                DeltaKind::Missing,
                &snapshot.workspace.workspace_id.0,
                None,
                None,
                "保存工作区绑定不存在",
            ));
            Observed::Unknown {
                reason: Text("保存工作区绑定不存在".into()),
            }
        };
        if a.workspace != snapshot.workspace.workspace_id.0 {
            delta.push(change(
                DeltaKind::Changed,
                &a.workspace,
                None,
                None,
                "当前连接位于另一个 worktree；恢复未切换文件写入位置",
            ));
        }
        let mut requirements: Vec<ResumeRequirement> = delta
            .iter()
            .map(|d| ResumeRequirement {
                subject_id: d.subject_id.clone(),
                action: Text(format!("复核：{}", d.reason.0)),
                available_evidence: Vec::new(),
            })
            .collect();
        for op in &snapshot.unresolved_operations {
            requirements.push(ResumeRequirement {
                subject_id: op.operation_id.clone(),
                action: Text("按 operation_id 查阅快照中的未结操作，使用其 verification_method 在原宿主核查结果；不要盲目重执行。".into()),
                available_evidence: Vec::new(),
            });
        }
        if current_task
            .owner_workflow_id
            .as_ref()
            .is_none_or(|w| w.0 != a.workflow)
        {
            requirements.push(ResumeRequirement {
                subject_id: input.task_id.clone(),
                action: Text("当前 workflow 没有该任务写权；按归属使用 task_claim，或由原所有者释放、操作者转交".into()),
                available_evidence: Vec::new(),
            });
        }
        let limit = match input.view {
            ResumeView::Compact => 0,
            ResumeView::Standard => 2,
            ResumeView::Full => 5,
        };
        let (related, related_more) = if limit == 0 || offset != 0 {
            (Vec::new(), offset == 0)
        } else {
            self.related_knowledge(&input.context_id.0, &a, &snapshot, &knowledge_refs, limit)?
        };
        let package = ResumePackage {
            schema_version: 1,
            returned_at: Timestamp(util::now()),
            saved_context: SavedContext {
                checkpoint_id: Identifier(checkpoint.clone()),
                checkpoint_sequence: Revision(seq),
                task_revision_at_save: Revision(revision),
                snapshot,
                service_workspace_observation,
                knowledge_refs,
                evidence_refs,
                fixed_knowledge,
                fixed_evidence,
            },
            current_task,
            current_workspace_observation: current_observation,
            current_delta: delta,
            resume_requirements: requirements,
            view: input.view,
            related_context: related,
            fixed_content_page: FixedContentPage {
                offset: offset as u32,
                returned: 0,
                total: 0,
            },
            omitted_sections: Vec::new(),
            omitted_categories: Vec::new(),
            has_more: false,
            next_cursor: None,
        };
        let package = fit_resume(package, related_more, &page_signature, input.byte_budget)?;
        util::json(&util::budget(package, input.byte_budget, Some(checkpoint))?)
    }
    pub(super) fn memory_get(&self, input: MemoryGetInput) -> Result<Value> {
        if input.ids.is_empty() || input.ids.len() > 100 {
            return Err(DomainError::invalid("memory_get 需要 1—100 个 ID"));
        }
        util::validate_budget(input.byte_budget)?;
        let mut conn = self.store.connect_query()?;
        let tx = conn.transaction()?;
        let a = self.access(&tx, &input.context_id.0, false)?;
        let filter = util::hash(util::canonical(
            &json!({"project":a.project,"ids":input.ids,"revision":input.revision}),
        )?);
        let offset = if let Some(c) = &input.cursor {
            let c = util::decode_cursor(c)?;
            if c["filter"].as_str() != Some(&filter) {
                return Err(DomainError::invalid("cursor 与当前 memory_get 不匹配"));
            }
            c["offset"]
                .as_i64()
                .filter(|offset| *offset >= 0)
                .ok_or_else(|| DomainError::invalid("cursor 位置必须为非负整数"))?
                as usize
        } else {
            0
        };
        if offset > input.ids.len() {
            return Err(DomainError::invalid("cursor 越界"));
        }
        let envelope = |next: Option<&str>| {
            util::payload_bytes(&MemoryGetOutput {
                records: &[],
                has_more: next.is_some(),
                next_cursor: next,
            })
        };
        let terminal = envelope(None)?;
        let mut records = Vec::new();
        let mut body_bytes = 0;
        let mut count = 0;
        let mut next = None;
        let mut threshold = input.byte_budget as usize;
        for (at, id) in input.ids.iter().enumerate().skip(offset) {
            let record =
                memory_record(&tx, &a.project, &id.0, input.revision.as_ref().map(|r| r.0))?;
            body_bytes += util::payload_bytes(&record)? + usize::from(!records.is_empty());
            records.push(record);
            // The entire remainder may be cheaper than one record plus its cursor.
            // Until a page fits, retain the cheapest one for the budget diagnostic.
            if count > 0 && terminal + body_bytes > threshold {
                break;
            }
            let cursor = (at + 1 < input.ids.len())
                .then(|| util::cursor(&json!({"filter":filter,"offset":at+1})))
                .transpose()?;
            let bytes = envelope(cursor.as_deref())? + body_bytes;
            if count == 0 || bytes <= threshold {
                count = records.len();
                next = cursor;
                threshold = bytes.max(input.byte_budget as usize);
            }
        }
        tx.commit()?;
        let out = util::budget(
            MemoryGetOutput {
                records: &records[..count],
                has_more: next.is_some(),
                next_cursor: next.as_deref(),
            },
            input.byte_budget,
            input.ids.get(offset).map(|id| id.0.clone()),
        )?;
        util::json(&out)
    }
}
struct FixedBodySizes {
    knowledge_prefix: Vec<usize>,
    evidence_prefix: Vec<usize>,
}

impl FixedBodySizes {
    fn new(knowledge: &[FixedKnowledge], evidence: &[FixedEvidence]) -> Result<Self> {
        let mut knowledge_prefix = Vec::with_capacity(knowledge.len() + 1);
        knowledge_prefix.push(0);
        let mut acc = 0usize;
        for item in knowledge {
            acc += util::payload_bytes(item)?;
            knowledge_prefix.push(acc);
        }
        let mut evidence_prefix = Vec::with_capacity(evidence.len() + 1);
        evidence_prefix.push(0);
        let mut acc = 0usize;
        for item in evidence {
            acc += util::payload_bytes(item)?;
            evidence_prefix.push(acc);
        }
        Ok(Self {
            knowledge_prefix,
            evidence_prefix,
        })
    }

    fn total_count(&self) -> usize {
        (self.knowledge_prefix.len() - 1) + (self.evidence_prefix.len() - 1)
    }

    fn array_delta(prefix: &[usize], count: usize) -> usize {
        if count == 0 {
            0
        } else {
            prefix[count] + (count - 1)
        }
    }

    fn delta(&self, count: usize) -> usize {
        let k_len = self.knowledge_prefix.len() - 1;
        let k = count.min(k_len);
        let e = count.saturating_sub(k_len);
        Self::array_delta(&self.knowledge_prefix, k) + Self::array_delta(&self.evidence_prefix, e)
    }
}

fn full_page_bytes(p: &mut ResumePackage, sizes: &FixedBodySizes) -> Result<usize> {
    let remaining = sizes.total_count();
    p.fixed_content_page.returned = remaining as u32;
    p.has_more = false;
    p.next_cursor = None;
    Ok(util::payload_bytes(p)? + sizes.delta(remaining))
}

fn partial_page_bytes(
    p: &mut ResumePackage,
    sizes: &FixedBodySizes,
    count: usize,
    signature: &str,
) -> Result<usize> {
    p.fixed_content_page.returned = count as u32;
    p.has_more = true;
    p.next_cursor = Some(util::cursor(&json!({
        "filter":signature,"checkpoint":p.saved_context.checkpoint_id,"offset":p.fixed_content_page.offset + count as u32
    }))?);
    Ok(util::payload_bytes(p)? + sizes.delta(count))
}

fn commit_fixed_page(
    p: &mut ResumePackage,
    mut knowledge: Vec<FixedKnowledge>,
    mut evidence: Vec<FixedEvidence>,
    count: usize,
    signature: &str,
) -> Result<()> {
    let total = knowledge.len() + evidence.len();
    if count >= total {
        p.saved_context.fixed_knowledge = knowledge;
        p.saved_context.fixed_evidence = evidence;
        p.fixed_content_page.returned = total as u32;
        p.has_more = false;
        p.next_cursor = None;
    } else {
        let k_take = count.min(knowledge.len());
        let e_take = count.saturating_sub(knowledge.len());
        knowledge.truncate(k_take);
        evidence.truncate(e_take);
        p.saved_context.fixed_knowledge = knowledge;
        p.saved_context.fixed_evidence = evidence;
        p.fixed_content_page.returned = count as u32;
        p.has_more = true;
        p.next_cursor = Some(util::cursor(&json!({
            "filter":signature,"checkpoint":p.saved_context.checkpoint_id,"offset":p.fixed_content_page.offset + count as u32
        }))?);
    }
    Ok(())
}

/// Find the largest fixed-body count that fits `budget` without cloning any body vectors.
/// Caller guarantees `p.saved_context.fixed_knowledge` and `fixed_evidence` are empty.
fn find_fitting_fixed_count(
    p: &mut ResumePackage,
    sizes: &FixedBodySizes,
    signature: &str,
    budget: u32,
    try_full: bool,
) -> Result<Option<usize>> {
    let remaining = sizes.total_count();
    if try_full && full_page_bytes(p, sizes)? <= budget as usize {
        return Ok(Some(remaining));
    }
    if remaining > 1 {
        let added = omit_once(p, ResumeSection::FixedReferenceBodies);
        let mut low = 0usize;
        let mut high = remaining;
        while low + 1 < high {
            let count = (low + high) / 2;
            if partial_page_bytes(p, sizes, count, signature)? <= budget as usize {
                low = count;
            } else {
                high = count;
            }
        }
        if low > 0 {
            return Ok(Some(low));
        }
        if added {
            p.omitted_sections.pop();
            p.omitted_categories.pop();
        }
    }
    p.fixed_content_page.returned = 0;
    p.has_more = false;
    p.next_cursor = None;
    Ok(None)
}

fn fit_resume(
    mut p: ResumePackage,
    related_more: bool,
    signature: &str,
    budget: u32,
) -> Result<ResumePackage> {
    let fits = |p: &ResumePackage| Ok::<_, DomainError>(util::payload_bytes(p)? <= budget as usize);
    let mut knowledge = std::mem::take(&mut p.saved_context.fixed_knowledge);
    let mut evidence = std::mem::take(&mut p.saved_context.fixed_evidence);
    let total = knowledge.len() + evidence.len();
    let offset = p.fixed_content_page.offset as usize;
    if offset > total {
        return Err(DomainError::invalid(
            "恢复 cursor 越界，正文可用性已变化，请刷新恢复",
        ));
    }
    p.fixed_content_page.total = total as u32;
    drop(evidence.drain(..offset.saturating_sub(knowledge.len())));
    drop(knowledge.drain(..offset.min(knowledge.len())));
    if related_more {
        omit(&mut p, ResumeSection::RelatedContext);
    }
    let has_fixed_bodies = p.view != ResumeView::Compact && offset < total;
    let sizes = if has_fixed_bodies {
        Some(FixedBodySizes::new(&knowledge, &evidence)?)
    } else {
        None
    };

    if let Some(sizes) = &sizes {
        let remaining = sizes.total_count();
        if full_page_bytes(&mut p, sizes)? <= budget as usize {
            commit_fixed_page(&mut p, knowledge, evidence, remaining, signature)?;
            return Ok(p);
        }
        if !p.related_context.is_empty() {
            p.related_context.clear();
            if !related_more {
                omit(&mut p, ResumeSection::RelatedContext);
            }
            if full_page_bytes(&mut p, sizes)? <= budget as usize {
                commit_fixed_page(&mut p, knowledge, evidence, remaining, signature)?;
                return Ok(p);
            }
        }
        // Full page already tested against this exact shell; skip redundant full check.
        if let Some(count) = find_fitting_fixed_count(&mut p, sizes, signature, budget, false)? {
            commit_fixed_page(&mut p, knowledge, evidence, count, signature)?;
            return Ok(p);
        }
        if !p.saved_context.snapshot.attempts.is_empty() {
            p.saved_context.snapshot.attempts.clear();
            omit(&mut p, ResumeSection::HistoricalAttempts);
            if let Some(count) = find_fitting_fixed_count(&mut p, sizes, signature, budget, true)? {
                commit_fixed_page(&mut p, knowledge, evidence, count, signature)?;
                return Ok(p);
            }
        }
        if !p.saved_context.snapshot.verifications.is_empty() {
            p.saved_context.snapshot.verifications.clear();
            omit(&mut p, ResumeSection::HistoricalVerifications);
            if let Some(count) = find_fitting_fixed_count(&mut p, sizes, signature, budget, true)? {
                commit_fixed_page(&mut p, knowledge, evidence, count, signature)?;
                return Ok(p);
            }
        }
    } else {
        p.fixed_content_page.returned = 0;
        if offset < total {
            omit(&mut p, ResumeSection::FixedReferenceBodies);
        }
        if p.view != ResumeView::Compact {
            if fits(&p)? {
                return Ok(p);
            }
            if !p.related_context.is_empty() {
                p.related_context.clear();
                if !related_more {
                    omit(&mut p, ResumeSection::RelatedContext);
                }
                if fits(&p)? {
                    return Ok(p);
                }
            }
        }
        if !p.saved_context.snapshot.attempts.is_empty() {
            p.saved_context.snapshot.attempts.clear();
            omit(&mut p, ResumeSection::HistoricalAttempts);
        }
        if p.view != ResumeView::Compact && fits(&p)? {
            return Ok(p);
        }
        if !p.saved_context.snapshot.verifications.is_empty() {
            p.saved_context.snapshot.verifications.clear();
            omit(&mut p, ResumeSection::HistoricalVerifications);
        }
        if fits(&p)? {
            return Ok(p);
        }
    }
    // Tiny metadata fields can cost less than their omission markers. Keep only reductions
    // that actually save bytes, so the budget error gives a usable minimum on retry.
    type Trim = fn(&mut ResumePackage);
    let trims: [(ResumeSection, Trim); 6] = [
        (ResumeSection::ReferencePurposes, |p| {
            let saved = &mut p.saved_context;
            for purpose in saved
                .knowledge_refs
                .iter_mut()
                .map(|r| &mut r.purpose)
                .chain(saved.evidence_refs.iter_mut().map(|r| &mut r.purpose))
            {
                if purpose.0.len() > 3 {
                    purpose.0 = "…".into();
                }
            }
        }),
        (ResumeSection::WorkspaceFileObservations, |p| {
            p.saved_context.snapshot.workspace.related_files.clear();
            p.saved_context
                .service_workspace_observation
                .related_files
                .clear();
            if let Observed::Known { value } = &mut p.current_workspace_observation {
                value.related_files.clear();
            }
        }),
        (ResumeSection::SnapshotNotes, |p| {
            p.saved_context.snapshot.no_references_reason = None;
        }),
        (ResumeSection::DerivedRequirements, |p| {
            p.resume_requirements.drain(..p.current_delta.len());
        }),
        (ResumeSection::FixedReferences, |p| {
            p.saved_context.knowledge_refs.clear();
            p.saved_context.evidence_refs.clear();
            p.omitted_sections
                .retain(|s| *s != ResumeSection::ReferencePurposes);
            p.omitted_categories.retain(|c| c.0 != "reference_purposes");
        }),
        (ResumeSection::SnapshotMetadata, |p| {
            let snapshot = &mut p.saved_context.snapshot;
            snapshot.completion_conditions.clear();
            if snapshot.scope.0.len() > 3 {
                snapshot.scope = Text("…".into());
            }
        }),
    ];
    let mut bytes = util::payload_bytes(&p)?;
    for (section, trim) in trims {
        let mut candidate = p.clone();
        trim(&mut candidate);
        omit(&mut candidate, section);
        let candidate_bytes = util::payload_bytes(&candidate)?;
        if candidate_bytes < bytes {
            p = candidate;
            bytes = candidate_bytes;
            if let Some(sizes) = &sizes {
                if let Some(count) =
                    find_fitting_fixed_count(&mut p, sizes, signature, budget, true)?
                {
                    commit_fixed_page(&mut p, knowledge, evidence, count, signature)?;
                    return Ok(p);
                }
                bytes = util::payload_bytes(&p)?;
            } else if bytes <= budget as usize {
                break;
            }
        }
    }
    if let Some(sizes) = &sizes {
        let remaining = sizes.total_count();
        let full_bytes = full_page_bytes(&mut p, sizes)?;
        let mut use_partial = false;
        if remaining > 1 {
            let added = omit_once(&mut p, ResumeSection::FixedReferenceBodies);
            let partial_bytes = partial_page_bytes(&mut p, sizes, 1, signature)?;
            if partial_bytes < full_bytes {
                use_partial = true;
            } else if added {
                p.omitted_sections.pop();
                p.omitted_categories.pop();
            }
        }
        let chosen = if use_partial { 1 } else { remaining };
        commit_fixed_page(&mut p, knowledge, evidence, chosen, signature)?;
    }
    Ok(p)
}

fn omit_once(p: &mut ResumePackage, section: ResumeSection) -> bool {
    if p.omitted_sections.contains(&section) {
        return false;
    }
    omit(p, section);
    true
}

fn omit(p: &mut ResumePackage, section: ResumeSection) {
    p.omitted_sections.push(section);
    let label = match section {
        ResumeSection::RelatedContext => "related_context",
        ResumeSection::FixedReferenceBodies => "fixed_reference_bodies",
        ResumeSection::HistoricalAttempts => "historical_attempts",
        ResumeSection::HistoricalVerifications => "historical_verifications",
        ResumeSection::ReferencePurposes => "reference_purposes",
        ResumeSection::FixedReferences => "fixed_references",
        ResumeSection::WorkspaceFileObservations => "workspace_file_observations",
        ResumeSection::SnapshotMetadata => "snapshot_metadata",
        ResumeSection::SnapshotNotes => "snapshot_notes",
        ResumeSection::DerivedRequirements => "derived_requirements",
    };
    p.omitted_categories.push(Text(label.into()));
}
fn change(
    kind: DeltaKind,
    id: &str,
    saved: Option<i64>,
    current: Option<i64>,
    reason: &str,
) -> ContextDelta {
    ContextDelta {
        kind,
        subject_id: Identifier(id.into()),
        saved_revision: saved.map(Revision),
        current_revision: current.map(Revision),
        reason: Text(reason.into()),
        applicability: Applicability::NeedsReview,
    }
}
fn pinned_knowledge(
    conn: &Connection,
    project: &str,
    checkpoint: &str,
    delta: &mut Vec<ContextDelta>,
) -> Result<(Vec<KnowledgeReference>, Vec<FixedKnowledge>)> {
    let mut stmt = conn.prepare(
        "SELECT r.ref_json,v.content_hash,v.claim,v.status,k.current_revision,k.status
         FROM checkpoint_knowledge_refs r
         LEFT JOIN knowledge_revisions v ON v.project_id=r.project_id AND v.id=r.object_id AND v.revision=r.revision
         LEFT JOIN knowledge k ON k.project_id=v.project_id AND k.id=v.id
         WHERE r.project_id=?1 AND r.checkpoint_id=?2 ORDER BY r.object_id,r.revision",
    )?;
    let mut rows = stmt.query(params![project, checkpoint])?;
    let mut refs = Vec::new();
    let mut fixed = Vec::new();
    while let Some(row) = rows.next()? {
        let r: KnowledgeReference = serde_json::from_str(&row.get::<_, String>(0)?)?;
        let current: Option<i64> = row.get(4)?;
        // The hash is NOT NULL on a stored revision, even when its claim is purged.
        match (
            row.get::<_, Option<String>>(1)?,
            row.get::<_, Option<String>>(2)?,
        ) {
            (None, _) => delta.push(change(
                DeltaKind::Missing,
                &r.knowledge_id.0,
                Some(r.revision.0),
                None,
                "固定知识版本不存在",
            )),
            (Some(_), None) => delta.push(change(
                DeltaKind::Purged,
                &r.knowledge_id.0,
                Some(r.revision.0),
                current,
                "固定知识正文已清除",
            )),
            (Some(hash), Some(claim))
                if util::hash(&claim) != hash
                    || r.content_sha256.as_ref().is_some_and(|h| h.0 != hash) =>
            {
                delta.push(change(
                    DeltaKind::Unknown,
                    &r.knowledge_id.0,
                    Some(r.revision.0),
                    current,
                    "固定版本哈希不一致，正文不能作为完整依据",
                ));
            }
            (Some(hash), Some(claim)) => {
                let status: String = row.get(3)?;
                let current_status: Option<String> = row.get(5)?;
                fixed.push(FixedKnowledge {
                    knowledge_id: r.knowledge_id.clone(),
                    revision: r.revision.clone(),
                    claim: Text(claim),
                    content_sha256: Sha256(hash),
                    status: serde_json::from_value(json!(status))?,
                });
                if current_status.as_deref() == Some("retracted") {
                    delta.push(change(
                        DeltaKind::Retracted,
                        &r.knowledge_id.0,
                        Some(r.revision.0),
                        current,
                        "当前知识已撤回；历史正文保留但须复核",
                    ));
                } else if current_status.as_deref() == Some("disputed") {
                    delta.push(change(
                        DeltaKind::Disputed,
                        &r.knowledge_id.0,
                        Some(r.revision.0),
                        current,
                        "当前知识处于争议状态",
                    ));
                } else if current != Some(r.revision.0) {
                    delta.push(change(
                        if current.is_none() {
                            DeltaKind::Missing
                        } else {
                            DeltaKind::Changed
                        },
                        &r.knowledge_id.0,
                        Some(r.revision.0),
                        current,
                        &format!(
                            "当前知识版本/状态已变化，状态={}",
                            current_status.unwrap_or_else(|| "missing".into())
                        ),
                    ));
                }
            }
        }
        refs.push(r);
    }
    Ok((refs, fixed))
}

fn pinned_evidence(
    conn: &Connection,
    project: &str,
    checkpoint: &str,
    delta: &mut Vec<ContextDelta>,
) -> Result<(Vec<EvidenceReference>, Vec<FixedEvidence>)> {
    let mut stmt = conn.prepare(
        "SELECT r.ref_json,e.content_hash,e.source_json,e.observation IS NULL
         FROM checkpoint_evidence_refs r
         LEFT JOIN evidence e ON e.project_id=r.project_id AND e.id=r.object_id AND e.revision=r.revision
         WHERE r.project_id=?1 AND r.checkpoint_id=?2 ORDER BY r.object_id,r.revision",
    )?;
    let mut rows = stmt.query(params![project, checkpoint])?;
    let mut refs = Vec::new();
    let mut fixed = Vec::new();
    while let Some(row) = rows.next()? {
        let r: EvidenceReference = serde_json::from_str(&row.get::<_, String>(0)?)?;
        match row.get::<_, Option<String>>(1)? {
            None => delta.push(change(
                DeltaKind::Missing,
                &r.evidence_id.0,
                Some(r.source_revision.0),
                None,
                "固定证据不存在",
            )),
            Some(hash) if hash != r.content_sha256.0 => {
                delta.push(change(
                    DeltaKind::Unknown,
                    &r.evidence_id.0,
                    Some(r.source_revision.0),
                    Some(r.source_revision.0),
                    "证据内容哈希不一致",
                ));
            }
            Some(_) => {
                fixed.push(serde_json::from_str(&row.get::<_, String>(2)?)?);
                if row.get::<_, bool>(3)? {
                    delta.push(change(
                        DeltaKind::Purged,
                        &r.evidence_id.0,
                        Some(r.source_revision.0),
                        Some(r.source_revision.0),
                        "证据正文已清除，保留来源元数据",
                    ));
                }
            }
        }
        refs.push(r);
    }
    Ok((refs, fixed))
}

fn ref_rows<T: serde::de::DeserializeOwned>(
    conn: &Connection,
    table: &str,
    project: &str,
    id: &str,
) -> Result<Vec<T>> {
    let mut s=conn.prepare(&format!("SELECT ref_json FROM {table} WHERE project_id=?1 AND checkpoint_id=?2 ORDER BY object_id,revision"))?;
    let rows = s
        .query_map(params![project, id], |r| r.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    rows.iter().map(|r| Ok(serde_json::from_str(r)?)).collect()
}
fn availability(body: &Option<String>) -> RecordAvailability {
    if body.is_some() {
        RecordAvailability::Available
    } else {
        RecordAvailability::Purged
    }
}

fn memory_record(
    conn: &Connection,
    project: &str,
    id: &str,
    revision: Option<i64>,
) -> Result<MemoryRecord> {
    if let Some((r,claim,hash,status,meta,key,scope))=conn.query_row("SELECT v.revision,v.claim,v.content_hash,v.status,v.metadata_json,k.key,k.scope_json FROM knowledge_revisions v JOIN knowledge k ON v.project_id=k.project_id AND v.id=k.id WHERE v.project_id=?1 AND v.id=?2 AND v.revision=coalesce(?3,k.current_revision)",params![project,id,revision],|r|Ok((r.get(0)?,r.get::<_,Option<String>>(1)?,r.get(2)?,r.get::<_,String>(3)?,r.get::<_,String>(4)?,r.get(5)?,r.get::<_,String>(6)?))).optional()? {
        return Ok(MemoryRecord::Found(FoundMemoryRecord::Knowledge {
            id: Identifier(id.into()), revision: Revision(r), availability: availability(&claim),
            key: Identifier(key), scope: serde_json::from_str(&scope)?,
            claim: claim.map(Text), content_sha256: Sha256(hash),
            status: serde_json::from_value(Value::String(status))?, metadata: serde_json::from_str(&meta)?,
        }));
    }
    if let Some((source,observation))=conn.query_row("SELECT source_json,observation FROM evidence WHERE project_id=?1 AND id=?2 AND revision=coalesce(?3,1)",params![project,id,revision],|r|Ok((r.get::<_,String>(0)?,r.get::<_,Option<String>>(1)?))).optional()? {
        return Ok(MemoryRecord::Found(FoundMemoryRecord::Evidence {
            id: Identifier(id.into()), availability: availability(&observation),
            source: serde_json::from_str(&source)?, observation: observation.map(Text),
        }));
    }
    if let Some((raw,sequence,task_id,observed))=conn.query_row("SELECT snapshot_json,sequence,task_id,service_observation_json FROM checkpoints WHERE project_id=?1 AND id=?2 AND (?3 IS NULL OR sequence=?3)",params![project,id,revision],|r|Ok((r.get::<_,String>(0)?,r.get(1)?,r.get(2)?,r.get::<_,String>(3)?))).optional()? {
        return Ok(MemoryRecord::Found(FoundMemoryRecord::Checkpoint {
            id: Identifier(id.into()), sequence: Revision(sequence), task_id: Identifier(task_id),
            snapshot: serde_json::from_str(&raw)?, service_workspace_observation: serde_json::from_str(&observed)?,
            knowledge_refs: ref_rows(conn, "checkpoint_knowledge_refs", project, id)?,
            evidence_refs: ref_rows(conn, "checkpoint_evidence_refs", project, id)?,
        }));
    }
    Ok(MemoryRecord::Missing {
        id: Identifier(id.into()),
        availability: RecordAvailability::Missing,
    })
}
