use crate::{
    AppResult,
    contracts::{DomainError, ErrorCode},
    readstore::{self, ListQuery, ReadStore},
};
use axum::{
    Json, Router,
    extract::{Path, Query, Request, State},
    http::{StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{path::PathBuf, sync::Arc};
use tokio::sync::Semaphore;

#[derive(Clone)]
struct App {
    root: PathBuf,
    token: String,
    authority: String,
    requests: Arc<Semaphore>,
}
struct WebError(StatusCode, String);
impl From<DomainError> for WebError {
    fn from(e: DomainError) -> Self {
        let status = match e.code {
            ErrorCode::InvalidInput => StatusCode::BAD_REQUEST,
            ErrorCode::ReferenceUnavailable => StatusCode::NOT_FOUND,
            _ => StatusCode::SERVICE_UNAVAILABLE,
        };
        let message = if e.message.0.contains("interrupted") {
            "查询超过时间限制，请缩小项目或记录类型范围".into()
        } else {
            e.message.0
        };
        Self(status, message)
    }
}
impl IntoResponse for WebError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.1}))).into_response()
    }
}
impl App {
    async fn read(
        &self,
        work: impl FnOnce(Option<ReadStore>) -> crate::error::Result<Value> + Send + 'static,
    ) -> Result<Json<Value>, WebError> {
        let permit = self.requests.clone().try_acquire_owned().map_err(|_| {
            WebError(
                StatusCode::SERVICE_UNAVAILABLE,
                "读取请求较多，请稍后重试".into(),
            )
        })?;
        let state = self.clone();
        let result = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let store = ReadStore::open(&state.root)?;
            work(store)
        })
        .await
        .map_err(|_| WebError(StatusCode::INTERNAL_SERVER_ERROR, "读取任务异常终止".into()))??;
        Ok(Json(result))
    }
}
fn required(store: Option<ReadStore>) -> crate::error::Result<ReadStore> {
    store.ok_or_else(|| {
        DomainError::new(ErrorCode::ReferenceUnavailable, "此数据目录尚无记忆数据库")
    })
}
async fn source(State(app): State<App>) -> Result<Json<Value>, WebError> {
    let root = app.root.clone();
    app.read(move |store| {
        if let Some(store) = store {
            let conn = store.connect()?;
            let mut payload = json!({
                "state": "ready",
                "data_dir": root,
                "read_only": true,
                "schema_version": crate::storage::SCHEMA_VERSION,
            });
            let summary = readstore::summary(&conn)?;
            if let (Some(dst), Some(src)) = (payload.as_object_mut(), summary.as_object()) {
                for (k, v) in src {
                    dst.insert(k.clone(), v.clone());
                }
            }
            Ok(payload)
        } else {
            Ok(json!({"state":"empty","data_dir":root,"read_only":true}))
        }
    })
    .await
}
async fn projects(
    State(app): State<App>,
    Query(query): Query<ListQuery>,
) -> Result<Json<Value>, WebError> {
    app.read(move |store| {
        let store = required(store)?;
        readstore::projects(&store.connect()?, &query)
    })
    .await
}
async fn project(State(app): State<App>, Path(id): Path<String>) -> Result<Json<Value>, WebError> {
    app.read(move |store| {
        let store = required(store)?;
        readstore::project(&store.connect()?, &id)
    })
    .await
}
async fn records(
    State(app): State<App>,
    Query(query): Query<ListQuery>,
) -> Result<Json<Value>, WebError> {
    app.read(move |store| {
        let store = required(store)?;
        readstore::records(&store.connect()?, &query)
    })
    .await
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct DetailQuery {
    revision: Option<i64>,
}
async fn detail(
    State(app): State<App>,
    Path((project, kind, id)): Path<(String, String, String)>,
    Query(query): Query<DetailQuery>,
) -> Result<Json<Value>, WebError> {
    app.read(move |store| {
        let store = required(store)?;
        readstore::detail(&store.connect()?, &project, &kind, &id, query.revision)
    })
    .await
}
async fn guard(State(app): State<App>, req: Request, next: Next) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok());
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok());
    let expected_origin = format!("http://{}", app.authority);
    let cross_site = req
        .headers()
        .get("sec-fetch-site")
        .is_some_and(|v| v != "same-origin" && v != "none");
    let mut response = if host != Some(app.authority.as_str())
        || origin.is_some_and(|v| v != expected_origin)
        || cross_site
    {
        WebError(StatusCode::FORBIDDEN, "只允许从本机查看器地址访问".into()).into_response()
    } else if req.method() != axum::http::Method::GET && req.method() != axum::http::Method::HEAD {
        WebError(StatusCode::METHOD_NOT_ALLOWED, "查看器仅支持读取".into()).into_response()
    } else if req.uri().path().starts_with("/api/")
        && req
            .headers()
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            != Some(app.token.as_str())
    {
        WebError(
            StatusCode::UNAUTHORIZED,
            "访问能力已失效，请重新打开终端输出的完整地址".into(),
        )
        .into_response()
    } else {
        next.run(req).await
    };
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    headers.insert(header::CONTENT_SECURITY_POLICY,"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'".parse().unwrap());
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.insert(header::X_FRAME_OPTIONS, "DENY".parse().unwrap());
    headers.insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    response
}
pub async fn serve(root: PathBuf, port: u16, require_token: bool) -> AppResult<()> {
    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?;
    let authority = listener.local_addr()?.to_string();
    let supplied_token = match std::env::var("RETENIXA_WEB_TOKEN") {
        Ok(value) => Some(value),
        Err(std::env::VarError::NotPresent) if !require_token => None,
        Err(_) => return Err("查看器要求有效的私有环境访问能力".into()),
    };
    let token = supplied_token.clone().unwrap_or_else(|| {
        format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        )
    });
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("RETENIXA_WEB_TOKEN 必须为 64 位十六进制访问能力".into());
    }
    let state = App {
        root,
        authority: authority.clone(),
        token: token.clone(),
        requests: Arc::new(Semaphore::new(8)),
    };
    let app = Router::new()
        .route(
            "/",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                    include_str!("../web/index.html"),
                )
            }),
        )
        .route(
            "/app.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    include_str!("../web/app.js"),
                )
            }),
        )
        .route(
            "/theme.js",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
                    include_str!("../web/theme.js"),
                )
            }),
        )
        .route(
            "/style.css",
            get(|| async {
                (
                    [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
                    include_str!("../web/style.css"),
                )
            }),
        )
        .route("/api/v1/source", get(source))
        .route("/api/v1/projects", get(projects))
        .route("/api/v1/projects/{project}", get(project))
        .route("/api/v1/records", get(records))
        .route("/api/v1/projects/{project}/{kind}/{id}", get(detail))
        .fallback(|| async { WebError(StatusCode::NOT_FOUND, "页面或接口不存在".into()) })
        .layer(middleware::from_fn_with_state(state.clone(), guard))
        .with_state(state);
    if supplied_token.is_some() {
        println!("Retenixa 只读记忆查看器：http://{authority}/");
    } else {
        println!("Retenixa 只读记忆查看器：http://{authority}/#access_token={token}");
    }
    println!("仅本机可访问；按 Ctrl+C 退出。");
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    Ok(())
}
