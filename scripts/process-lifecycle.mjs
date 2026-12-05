// Track close (including failed spawn) before callers begin protocol I/O.
export function trackProcess(child, failPending) {
  let state = null;
  let failure = null;
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    state = {code, signal};
    resolve(state);
  }));
  const fail = error => {
    failure ??= error;
    failPending(error);
  };
  child.on('error', fail);
  child.stdin.on('error', error => { fail(error); child.kill(); });
  child.once('exit', (code, signal) => fail(Error('child exited: ' + code + ' ' + signal)));
  return {
    get failure() { return failure; },
    async close(graceMs = 3000) {
      if (state) return state;
      if (!child.stdin.destroyed) child.stdin.end();
      const killTimer = setTimeout(() => child.kill('SIGKILL'), graceMs);
      let deadline;
      try {
        return await Promise.race([closed, new Promise((_, reject) => {
          deadline = setTimeout(() => {
            child.stdin.destroy();
            child.stdout.destroy();
            child.stderr.destroy();
            child.unref();
            reject(Error('child close deadline exceeded'));
          }, graceMs + 2000);
        })]);
      } finally {
        clearTimeout(killTimer);
        clearTimeout(deadline);
      }
    },
  };
}
