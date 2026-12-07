// WebSocket client: transport sync, MIDI CC relay (outgoing, from Web MIDI
// API), live recording feed, hardware/node status.
const Ws = (() => {
  let socket = null;
  const listeners = {};

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${proto}//${location.host}/ws`);
    socket.addEventListener('open', () => emit('open'));
    socket.addEventListener('close', () => {
      emit('close');
      setTimeout(connect, 1500); // auto-reconnect
    });
    socket.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      emit(msg.type, msg);
      emit('*', msg);
    });
  }

  function send(obj) {
    if (socket && socket.readyState === 1) socket.send(JSON.stringify(obj));
  }

  function on(type, fn) {
    (listeners[type] = listeners[type] || []).push(fn);
  }

  function emit(type, payload) {
    (listeners[type] || []).forEach((fn) => fn(payload));
  }

  return { connect, send, on };
})();
