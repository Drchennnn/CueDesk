/**
 * Unified audio capture router matching MeetingCopilot's LoopbackCapture / MicCapture runtime contract:
 * - LoopbackCapture: new LoopbackCapture(); await cap.start((buf, ts) => ...)
 * - MicCapture: new MicCapture(); await mic.start(deviceId, (buf, ts) => ..., opts?)
 *
 * Modes:
 * - audioSource === 'system': LoopbackCapture (or MicCapture with themDeviceId on macOS/input platforms)
 *   feeds channel "them"; optional secondary MicCapture feeds channel "me".
 * - audioSource === 'mic': MicCapture directly feeds channel "them" (for in-person / speakerphone interviews).
 */
export function createAudioController({
  LoopbackCapture,
  MicCapture,
  platform = 'win32',
  sendPcm,
  notifyStarted,
  notifyStopped,
  onError = () => {}
}) {
  let primary = null;
  let secondaryMic = null;
  let active = false;
  let currentSource = 'system';
  let currentMicEnabled = false;
  let currentMicDeviceId = '';
  let currentThemDeviceId = '';
  let captureEpoch = 0;
  let opQueue = Promise.resolve();

  function serialize(fn) {
    const job = opQueue.then(fn, fn);
    opQueue = job.catch(() => {});
    return job;
  }

  async function stopInternal() {
    captureEpoch += 1;
    const wasActive = active;
    active = false;
    try { await primary?.stop?.(); } catch {}
    try { await secondaryMic?.stop?.(); } catch {}
    primary = null;
    secondaryMic = null;
    if (wasActive) {
      try { notifyStopped(); } catch {}
    }
  }

  async function start({
    audioSource = 'system',
    micEnabled = false,
    micDeviceId = '',
    themDeviceId = ''
  } = {}) {
    return serialize(async () => {
      await stopInternal();
      currentSource = audioSource === 'mic' ? 'mic' : 'system';
      currentMicEnabled = Boolean(micEnabled);
      currentMicDeviceId = String(micDeviceId || '');
      currentThemDeviceId = String(themDeviceId || '');

      const epoch = captureEpoch;
      const onThemPcm = (buf, ts) => {
        if (epoch === captureEpoch) sendPcm(buf, ts, 'them');
      };
      const onMePcm = (buf, ts) => {
        if (epoch === captureEpoch) sendPcm(buf, ts, 'me');
      };

      try {
        if (currentSource === 'mic') {
          const cap = new MicCapture();
          primary = cap;
          await cap.start(currentMicDeviceId || undefined, onThemPcm);
        } else if (platform === 'darwin') {
          const cap = new MicCapture();
          primary = cap;
          await cap.start(currentThemDeviceId || undefined, onThemPcm, { audioProcessing: false });
        } else {
          const loopback = new LoopbackCapture();
          primary = loopback;
          await loopback.start(onThemPcm);
          if (currentMicEnabled) {
            const mic = new MicCapture();
            try {
              await mic.start(currentMicDeviceId || undefined, onMePcm);
              if (epoch !== captureEpoch) {
                await mic.stop?.().catch(() => {});
              } else {
                secondaryMic = mic;
              }
            } catch (micErr) {
              await mic.stop?.().catch(() => {});
              secondaryMic = null;
              onError(`辅助麦克风启动失败（已继续系统音频采集）：${micErr?.message || micErr}`);
            }
          }
        }
        active = true;
        notifyStarted();
        return { ok: true, audioSource: currentSource, secondaryMicActive: Boolean(secondaryMic) };
      } catch (err) {
        await stopInternal();
        throw err;
      }
    });
  }

  async function stop() {
    return serialize(stopInternal);
  }

  async function setSecondaryMic(enabled, micDeviceId = currentMicDeviceId) {
    return serialize(async () => {
      const nextEnabled = Boolean(enabled);
      const nextDeviceId = String(micDeviceId || '');
      const deviceChanged = nextDeviceId !== currentMicDeviceId;
      currentMicEnabled = nextEnabled;
      currentMicDeviceId = nextDeviceId;
      if (!active || currentSource !== 'system') return { ok: true, secondaryMicActive: false };

      if (nextEnabled) {
        if (secondaryMic && !deviceChanged) {
          return { ok: true, secondaryMicActive: true };
        }
        if (secondaryMic) {
          try { await secondaryMic.stop?.(); } catch {}
          secondaryMic = null;
        }
        const epoch = captureEpoch;
        const mic = new MicCapture();
        try {
          await mic.start(currentMicDeviceId || undefined, (buf, ts) => {
            if (epoch === captureEpoch && secondaryMic === mic) sendPcm(buf, ts, 'me');
          });
          if (epoch !== captureEpoch || !active || !currentMicEnabled) {
            await mic.stop?.().catch(() => {});
          } else {
            secondaryMic = mic;
          }
        } catch (err) {
          await mic.stop?.().catch(() => {});
          throw err;
        }
      } else if (secondaryMic) {
        try { await secondaryMic.stop?.(); } catch {}
        secondaryMic = null;
      }
      return { ok: true, secondaryMicActive: Boolean(secondaryMic) };
    });
  }

  function getStatus() {
    return {
      active,
      audioSource: currentSource,
      secondaryMicActive: Boolean(secondaryMic)
    };
  }

  return { start, stop, setSecondaryMic, getStatus };
}
