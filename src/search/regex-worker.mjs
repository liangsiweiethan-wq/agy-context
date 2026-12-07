import { isMainThread, parentPort, workerData } from 'node:worker_threads';

if (!isMainThread && workerData?.bootSab instanceof SharedArrayBuffer) {
  const bootCtrl = new Int32Array(workerData.bootSab);
  Atomics.store(bootCtrl, 0, 1);
  Atomics.notify(bootCtrl, 0);
}

if (!isMainThread && parentPort) {
  parentPort.on('message', (msg) => {
    const { sab, replyPort, pattern, items } = msg ?? {};
    const ctrl = sab instanceof SharedArrayBuffer ? new Int32Array(sab) : null;

    try {
      const re = new RegExp(pattern, 'iu');
      const matches = [];

      if (Array.isArray(items)) {
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i];
          if (!item || typeof item.text !== 'string') continue;
          re.lastIndex = 0;
          const m = re.exec(item.text);
          if (m) {
            matches.push({
              step_index: item.step_index ?? item.stepIndex,
              index: m.index,
              match_len: m[0].length,
            });
          }
        }
      }

      if (replyPort) {
        replyPort.postMessage({ ok: true, matches });
      }
    } catch (err) {
      if (replyPort) {
        try {
          replyPort.postMessage({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        } catch {
          // Ignore reply port failure
        }
      }
    } finally {
      if (replyPort) {
        try {
          replyPort.close();
        } catch {
          // Ignore port close failure
        }
      }
      if (ctrl) {
        Atomics.store(ctrl, 0, 1);
        Atomics.notify(ctrl, 0);
      }
    }
  });
}
