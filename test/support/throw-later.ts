// TEST-ONLY PRELOAD. Throws from a timer inside the real server process, to prove that a
// failure nobody anticipated is logged as a fixed diagnostic rather than as a stack trace.
setTimeout(() => {
  throw new Error('uncaught private-sentinel postgres://user:pw-sentinel@db.internal/x at /srv/private/path-sentinel');
}, 400);
