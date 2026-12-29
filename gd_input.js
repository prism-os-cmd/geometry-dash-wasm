/*
 * Geometry Dash WASM - Input System
 * Input interception, monitoring and performance tracking.
 */

(function () {
  'use strict';

  var el = Module.canvas;
  var head = 0;

  var keys = new Map();
  var pointers = new Map();

  var buttonCounts = [0, 0, 0];
  var pointerButtons = new Map();

  var queueSamples = [];
  var frameSamples = [];

  var lastFrame = 0;
  var frameN = 0;
  var focusAcked = false;
  var mouseButtons = 0;

  var benchmark = null;

  // INPUT CONFIGURATION

  var interception = {
    enabled: true,
    keyboard: true,
    mouse: true,
    touch: true,
    pen: true,
    blockedKeys: new Set(),
    blockedButtons: new Set(),
    listeners: new Set(),
    eventCount: 0
  };

  // PUBLIC INPUT API

  Module.gdInputControl = {
    enable: function () {
      interception.enabled = true;
    },

    disable: function () {
      interception.enabled = false;
      releaseAll();
    },

    setKeyboard: function (value) {
      interception.keyboard = !!value;
      if (!value) releaseKeys();
    },

    setMouse: function (value) {
      interception.mouse = !!value;
      if (!value) releaseMouse();
    },

    setTouch: function (value) {
      interception.touch = !!value;
      if (!value) releasePointers();
    },

    setPen: function (value) {
      interception.pen = !!value;
      if (!value) releasePointers();
    },

    blockKey: function (key) {
      interception.blockedKeys.add(key);
    },

    unblockKey: function (key) {
      interception.blockedKeys.delete(key);
    },

    blockButton: function (button) {
      interception.blockedButtons.add(button);
    },

    unblockButton: function (button) {
      interception.blockedButtons.delete(button);
    },

    clearBlocks: function () {
      interception.blockedKeys.clear();
      interception.blockedButtons.clear();
    },

    onInput: function (callback) {
      if (typeof callback === 'function') {
        interception.listeners.add(callback);
      }

      return function () {
        interception.listeners.delete(callback);
      };
    },

    getState: function () {
      return {
        enabled: interception.enabled,
        keyboard: interception.keyboard,
        mouse: interception.mouse,
        touch: interception.touch,
        pen: interception.pen,
        keys: Array.from(keys.keys()),
        mouseButtons: mouseButtons,
        pointers: pointers.size,
        queuedEvents: Module.gdInputQueue.length - head,
        eventCount: interception.eventCount
      };
    }
  };

  // BENCHMARK

  Module.gdBeginBenchmark = function (durationMs) {
    benchmark = {
      duration: Math.max(
        1000,
        Math.min(60000, durationMs || 20000)
      ),
      start: null,
      previous: 0,
      frames: [],
      input: [],
      heap: 0
    };

    Module.gdBenchmark = {
      running: true,
      elapsedMs: 0
    };
  };

  // PUBLIC STATE

  Module.gdKeyState = new Uint8Array(256);

  Module.gdInputStats = {
    samples: 0,
    queueMs: 0,
    queueP95Ms: 0,
    frameP95Ms: 0,
    pointerClient: null,
    pointerGame: null
  };

  function ready() {
    // FIX: nothing else sets this flag, so set it once the runtime has started.
    if (window.__gdRuntimeReady) window.__gdInputReady = true;
    return window.__gdInputReady === true;
  }

  function timestamp(e) {
    var now = performance.now();
    var stamp = e && e.timeStamp;

    return stamp > 0 &&
      stamp <= now &&
      now - stamp < 60000
      ? stamp
      : now;
  }

  // EVENT MONITOR

  function notify(type, data) {
    interception.eventCount++;

    var event = {
      type: type,
      data: data,
      timestamp: performance.now()
    };

    interception.listeners.forEach(function (callback) {
      try {
        callback(event);
      } catch (e) {
        console.warn('[gd-input] listener error:', e);
      }
    });
  }

  // INPUT QUEUE

  function push(msg, wp, lp, time) {
    var entry = [
      msg | 0,
      wp | 0,
      lp | 0,
      time || performance.now()
    ];

    Module.gdInputQueue.push(entry);

    notify('queue', {
      message: entry[0],
      wparam: entry[1],
      lparam: entry[2]
    });
  }

  // POINTER POSITION

  function position(e) {
    var r = el.getBoundingClientRect();

    var width = el.width || 1920;
    var height = el.height || 1080;

    var x = Math.max(
      0,
      Math.min(
        width - 1,
        Math.round(
          (e.clientX - r.left) * width / r.width
        )
      )
    );

    var y = Math.max(
      0,
      Math.min(
        height - 1,
        Math.round(
          (e.clientY - r.top) * height / r.height
        )
      )
    );

    Module.gdCursorPos[0] = x;
    Module.gdCursorPos[1] = y;

    Module.gdInputStats.pointerClient = [
      e.clientX,
      e.clientY
    ];

    Module.gdInputStats.pointerGame = [x, y];

    notify('pointer-position', {
      x: x,
      y: y
    });

    return (x & 65535) | (y << 16);
  }

  function cursor() {
    return (
      (Module.gdCursorPos[0] & 65535) |
      (Module.gdCursorPos[1] << 16)
    );
  }

  // STATISTICS

  function percentile(values) {
    if (!values.length) return 0;

    var sorted = values.slice().sort(function (a, b) {
      return a - b;
    });

    return sorted[
      Math.ceil(sorted.length * 0.95) - 1
    ];
  }

  // GAME INPUT POLLING

  Module.gdPollInput = function () {
    if (head >= Module.gdInputQueue.length) {
      return null;
    }

    var entry = Module.gdInputQueue[head++];

    if (
      entry[0] === 0x100 ||
      entry[0] === 0x201 ||
      entry[0] === 0x204
    ) {
      var delay = Math.max(
        0,
        performance.now() - entry[3]
      );

      queueSamples.push(delay);

      if (queueSamples.length > 120) {
        queueSamples.shift();
      }

      Module.gdInputStats.queueMs = delay;
      Module.gdInputStats.samples++;

      Module.gdInputStats.queueP95Ms =
        percentile(queueSamples);

      if (benchmark) {
        benchmark.input.push(delay);
      }
    }

    if (head >= Module.gdInputQueue.length) {
      Module.gdInputQueue.length = 0;
      head = 0;
    }

    return entry;
  };

  // FRAME MEASUREMENT

  Module.gdMeasureFrame = function () {
    var now = performance.now();

    if (benchmark && !document.hidden) {
      var b = benchmark;

      if (b.start === null) {
        b.start = now;
      } else {
        b.frames.push(now - b.previous);
      }

      b.previous = now;

      if (Module.HEAPU8) {
        b.heap = Math.max(
          b.heap,
          Module.HEAPU8.byteLength / 1048576
        );
      }

      var elapsed = now - b.start;

      Module.gdBenchmark.elapsedMs = elapsed;

      if (elapsed >= b.duration && b.frames.length) {
        Module.gdBenchmark = {
          running: false,
          frames: b.frames.length,
          elapsedMs: elapsed,
          meanFps: b.frames.length * 1000 / elapsed,
          frameP95Ms: percentile(b.frames),
          frameMaxMs: Math.max.apply(null, b.frames),
          inputP95Ms: b.input.length
            ? percentile(b.input)
            : null,
          heapMiB: b.heap
        };

        benchmark = null;
      }
    }

    if (lastFrame && !document.hidden) {
      frameSamples.push(now - lastFrame);

      if (frameSamples.length > 120) {
        frameSamples.shift();
      }

      if (++frameN % 30 === 0) {
        Module.gdInputStats.frameP95Ms =
          percentile(frameSamples);
      }
    }

    lastFrame = now;
  };

  // FOCUS

  function acknowledgeFocus() {
    if (focusAcked || !ready()) return;

    focusAcked = true;

    push(6, 1, 0);
    push(7, 0, 0);
    push(0x1c, 1, 0);
  }

  window.__gdAckFocus = acknowledgeFocus;

  // MOUSE BUTTONS

  var downMsg = [0x201, 0x207, 0x204];
  var upMsg = [0x202, 0x208, 0x205];

  function setButton(b, down, lp, time) {
    var count = buttonCounts[b];

    buttonCounts[b] += down ? 1 : -1;

    var vk = [1, 4, 2][b];

    Module.gdKeyState[vk] =
      buttonCounts[b] ? 1 : 0;

    if (down && count === 0) {
      push(
        downMsg[b],
        b === 2 ? 2 : b === 1 ? 16 : 1,
        lp,
        time
      );
    }

    if (!down && buttonCounts[b] === 0) {
      push(upMsg[b], 0, lp, time);
      push(0x200, 0, lp, time);
    }
  }

  function syncMouse(mask, lp, time) {
    [1, 4, 2].forEach(function (bit, b) {
      if (
        (mouseButtons & bit) !==
        (mask & bit)
      ) {
        setButton(b, !!(mask & bit), lp, time);
      }
    });

    mouseButtons = mask;
  }

  // RELEASE POINTER

  function releasePointer(id, time) {
    if (!pointers.has(id)) return;

    var button = pointerButtons.get(id);
    var lp = pointers.get(id);

    pointers.delete(id);
    pointerButtons.delete(id);

    setButton(button, false, lp, time);
  }

  function releasePointers() {
    pointers.forEach(function (_, id) {
      releasePointer(id);
    });
  }

  function releaseMouse() {
    syncMouse(0, cursor());
  }

  function releaseKeys() {
    keys.forEach(function (lp, vk) {
      push(
        0x101,
        vk,
        lp | -1073741824
      );
    });

    keys.clear();
  }

  function releaseAll() {
    if (benchmark) {
      benchmark = null;

      Module.gdBenchmark = {
        running: false,
        error: 'Interrupted: keep the game focused for the test'
      };
    }

    releaseMouse();
    releasePointers();
    releaseKeys();

    Module.gdKeyState.fill(0);

    focusAcked = false;
    lastFrame = 0;
    frameSamples.length = 0;
  }

  // POINTER DOWN

  el.addEventListener('pointerdown', function (e) {
    if (!ready() || !interception.enabled) return;
    if (e.button > 2) return;

    if (interception.blockedButtons.has(e.button)) {
      e.preventDefault();
      return;
    }

    if (
      e.pointerType === 'mouse' &&
      !interception.mouse
    ) return;

    if (
      e.pointerType === 'touch' &&
      !interception.touch
    ) return;

    if (
      e.pointerType === 'pen' &&
      !interception.pen
    ) return;

    acknowledgeFocus();

    el.focus({ preventScroll: true });

    var lp = position(e);
    var b = e.pointerType === 'mouse' ? e.button : 0;

    notify('pointerdown', {
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      button: b
    });

    if (e.pointerType === 'mouse') {
      syncMouse(
        e.buttons === undefined
          ? mouseButtons | [1, 4, 2][b]
          : e.buttons,
        lp,
        timestamp(e)
      );

      try {
        el.setPointerCapture(e.pointerId);
      } catch (_) {}

      e.preventDefault();
      return;
    }

    if (pointers.has(e.pointerId)) return;

    pointers.set(e.pointerId, lp);
    pointerButtons.set(e.pointerId, b);

    setButton(b, true, lp, timestamp(e));

    try {
      el.setPointerCapture(e.pointerId);
    } catch (_) {}

    e.preventDefault();
  }, { passive: false });

  // POINTER MOVE

  el.addEventListener('pointermove', function (e) {
    if (!ready() || !interception.enabled) return;

    var lp = position(e);

    if (
      e.pointerType === 'mouse' &&
      interception.mouse &&
      e.buttons !== undefined
    ) {
      syncMouse(e.buttons, lp, timestamp(e));
    }

    if (pointers.has(e.pointerId)) {
      pointers.set(e.pointerId, lp);
    }

    var wp =
      (buttonCounts[0] ? 1 : 0) |
      (buttonCounts[2] ? 2 : 0) |
      (buttonCounts[1] ? 16 : 0);

    var q = Module.gdInputQueue;
    var tail = q[q.length - 1];

    if (
      q.length > head &&
      tail[0] === 0x200
    ) {
      q[q.length - 1] = [
        0x200,
        wp,
        lp,
        timestamp(e)
      ];
    } else {
      push(0x200, wp, lp, timestamp(e));
    }
  });

  // POINTER RELEASE

  [
    'pointerup',
    'pointercancel',
    'lostpointercapture'
  ].forEach(function (name) {
    el.addEventListener(name, function (e) {
      if (e.pointerType === 'mouse') {
        syncMouse(
          name === 'pointerup'
            ? (e.buttons || 0)
            : 0,
          cursor(),
          timestamp(e)
        );
      } else {
        releasePointer(
          e.pointerId,
          timestamp(e)
        );
      }

      notify(name, {
        pointerId: e.pointerId,
        pointerType: e.pointerType
      });
    });
  });

  el.addEventListener('contextmenu', function (e) {
    e.preventDefault();
  });

  // MOUSE WHEEL

  el.addEventListener('wheel', function (e) {
    if (
      !ready() ||
      !interception.enabled ||
      !interception.mouse ||
      (!e.deltaX && !e.deltaY)
    ) return;

    var vertical =
      Math.abs(e.deltaY) >= Math.abs(e.deltaX);

    var notch =
      (vertical ? -e.deltaY : -e.deltaX) > 0
        ? 120
        : -120;

    push(
      vertical ? 0x20a : 0x20e,
      (notch & 65535) << 16,
      position(e),
      timestamp(e)
    );

    notify('wheel', {
      deltaX: e.deltaX,
      deltaY: e.deltaY
    });

    e.preventDefault();
  }, { passive: false });

  // KEYBOARD

  var VK = {
    Escape: 27,
    Space: 32,
    Enter: 13,
    Backspace: 8,
    Tab: 9,
    ArrowLeft: 37,
    ArrowUp: 38,
    ArrowRight: 39,
    ArrowDown: 40
  };

  var scan = {
    Escape: 1,
    Space: 57,
    Enter: 28,
    Backspace: 14,
    Tab: 15,
    ArrowLeft: 75,
    ArrowUp: 72,
    ArrowRight: 77,
    ArrowDown: 80,
    KeyW: 17,
    KeyA: 30,
    KeyS: 31,
    KeyD: 32,
    KeyQ: 16,
    KeyE: 18,
    KeyR: 19,
    KeyF: 33,
    KeyP: 25
  };

  function key(e, down) {
    if (
      !ready() ||
      !interception.enabled ||
      !interception.keyboard
    ) return;

    var vk = VK[e.code] || e.keyCode || 0;

    if (!vk || vk > 255) return;

    if (interception.blockedKeys.has(e.code)) {
      if (down) e.preventDefault();
      return;
    }

    if (
      down &&
      (
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.target.closest &&
        e.target.closest(
          'button,input,textarea,select,a'
        )
      )
    ) return;

    if (!down && !keys.has(vk)) return;

    if (
      e.repeat &&
      (
        e.code === 'Space' ||
        e.code.indexOf('Arrow') === 0
      )
    ) {
      e.preventDefault();
      return;
    }

    var lp = 1 | ((scan[e.code] || 0) << 16);

    if (e.code.indexOf('Arrow') === 0) {
      lp |= 0x1000000;
    }

    if (down && keys.has(vk)) {
      lp |= 0x40000000;
    }

    if (!down) {
      lp |= -1073741824;
    }

    Module.gdKeyState[vk] = down ? 1 : 0;

    if (down) {
      keys.set(vk, lp);
    } else {
      keys.delete(vk);
    }

    push(
      down ? 0x100 : 0x101,
      vk,
      lp,
      timestamp(e)
    );

    notify(down ? 'keydown' : 'keyup', {
      key: e.key,
      code: e.code,
      keyCode: vk
    });

    if (down) {
      var ch =
        e.key && e.key.length === 1
          ? e.key.charCodeAt(0)
          : e.code === 'Backspace'
            ? 8
            : e.code === 'Enter'
              ? 13
              : 0;

      if (ch) {
        push(
          0x102,
          ch,
          lp,
          timestamp(e)
        );
      }
    }

    if (VK[e.code]) {
      e.preventDefault();
    }
  }

  window.addEventListener('keydown', function (e) {
    key(e, true);
  }, { capture: true });

  window.addEventListener('keyup', function (e) {
    key(e, false);
  }, { capture: true });

  // FOCUS AND VISIBILITY

  window.addEventListener('blur', releaseAll);

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      releaseAll();
    }
  });

  // INITIALIZATION

  el.tabIndex = 0;

  console.info('[gd-input] Input system initialized.');

})();
