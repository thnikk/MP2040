// Scene script for the listing clips. One run = one board; the beats are chosen
// from what the board reports (LED mode, LED count, input mode), so every model
// gets a clip that fits its hardware without a script per board.
//
// Layout of a clip:
//   1. remap a control in the key modal (unmap the current one, assign another)
//   2. LED beat: whichever mode the board does NOT default to
//      - default Custom -> switch to Cycle and drag the speed slider up/down
//      - default Cycle  -> switch to Custom and give one key a colour
//   3. save, so the clip ends on the confirmation toast
//
// Everything stays on the Layout page: the Settings sections are out of scope
// for the listing clips.

export async function runScene(cap, { boardId, cut = 'listing' }) {
  const caps = JSON.parse(await cap.eval(`JSON.stringify((() => {
    const panel = document.getElementById('board-panel');
    return {
      pins: Array.from(panel.querySelectorAll('[id^=pin]:not([id$="-label"]), [id^=key]')).map((el) => el.id),
      leds: Array.from(panel.querySelectorAll('[id^=led]')).map((el) => el.id),
      ledCount: currentOptions?.led?.ledCount ?? 0,
      ledMode: currentOptions?.led?.ledMode ?? 0,
      inputMode: currentOptions?.defaultInputMode ?? 1,
    };
  })())`));

  if (!caps.pins.length) throw new Error(`${boardId}: no clickable keys in the board view`);

  // Not the first key, so the highlight does not sit in a corner of the graphic.
  const pin = caps.pins[Math.min(2, caps.pins.length - 1)];

  await cap.sleep(450);


  // 1. Key modal: unmap what is there, then map something else.
  await cap.click(`#${pin}`, { move: 380 });
  await cap.cdp.waitFor('#key-modal:not([hidden])');
  await cap.sleep(250);
  await cap.card(caps.inputMode >= 3 ? 'Button mapping' : 'Key mapping');
  if (caps.inputMode >= 3) await remapGamepad(cap);
  else await remapKeyboard(cap);
  await cap.cardHide();
  await cap.click('#key-modal-save', { move: 380 });
  await cap.sleep(250);

  // 2. LED beats: each board shows its own default mode's beat first, then
  //    the other mode. Cycle defaults run the speed drag first; Custom
  //    defaults colour a key first (both boards have per-key LED elements).
  if (caps.ledCount > 0) {
    if (caps.ledMode === 0) {
      await showKeyColor(cap, caps.leds);
      await showModeTour(cap, cut);
      await setLedMode(cap, '1');
      await cap.sleep(250);
      await showSpeed(cap);
    } else {
      await showSpeed(cap);
      await showModeTour(cap, cut);
      await setLedMode(cap, '0');
      await cap.sleep(300);
      await showKeyColor(cap, caps.leds);
    }
  } else {
    // No LEDs on this board: show a gamepad setting that actually applies to
    // it (macros only run in keyboard mode, so they would be inert here).
    await showSocd(cap);
  }

  // 3. Save and let the toast land.
  await cap.sleep(250);
  await cap.click('#save', { move: 380 });
  await cap.sleep(800);
}

// ---------------------------------------------------------------- key modal
async function remapKeyboard(cap) {
  // Clicking the selected key clears it, which is the visible "unmap" step.
  const current = await boxOf(cap, '#key-modal-keyboard .kb-key.selected');
  if (current) {
    await cap.moveToPoint(current.x, current.y, 340);
    await cap.clickPoint(current.x, current.y, 200);
  }

  const target = JSON.parse(await cap.eval(`JSON.stringify((() => {
    const keys = Array.from(document.querySelectorAll('#key-modal-keyboard .kb-key'));
    const selected = keys.find((k) => k.classList.contains('selected'));
    const wanted = ['Copy', 'Mute', 'A', 'Enter', 'Play'];
    const el = wanted.map((label) => keys.find((k) => k.textContent.trim() === label && k !== selected)).find(Boolean)
      || keys.find((k) => k !== selected && !k.classList.contains('spacer'));
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })())`));
  if (!target) throw new Error('keyboard picker is empty');
  await cap.moveToPoint(target.x, target.y, 340);
  await cap.clickPoint(target.x, target.y, 220);
}

async function remapGamepad(cap) {
  // Gamepad boards open the modal on the Gamepad tab: the picker is the
  // controller graphic, not the keyboard grid. Selection is drawn as a green
  // stroke on the control, so read that rather than the tag labels (whose ids
  // are label-btn-<id>, not label-<id>).
  const selected = JSON.parse(await cap.eval(`JSON.stringify((() => {
    const widget = document.getElementById('key-modal-gamepad-widget');
    if (!widget) return [];
    return Array.from(widget.querySelectorAll('[id^=btn]'))
      .filter((el) => {
        const stroke = (el.style.stroke || '').replace(/\\s/g, '').toLowerCase();
        return stroke === '#00ff00' || stroke === 'rgb(0,255,0)';
      })
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { id: el.id, x: r.x + r.width / 2, y: r.y + r.height / 2 };
      });
  })())`));

  for (const control of selected) {
    await cap.moveToPoint(control.x, control.y, 380);
    await cap.clickPoint(control.x, control.y, 200);
  }

  // Map the A button, unless that is the control just cleared.
  const nextId = selected.some((c) => c.id === 'btn-b1') ? 'btn-b2' : 'btn-b1';
  const next = await boxOf(cap, `#${nextId}`);
  if (!next) throw new Error('controller widget button not found');
  await cap.moveToPoint(next.x, next.y, 340);
  await cap.clickPoint(next.x, next.y, 220);
}

// --------------------------------------------------------------- LED beats
// Fightstick-relevant setting for boards with no LED strip: SOCD cleaning.
// Ends back on the Layout page so the save beat is the same for every clip.
async function showSocd(cap) {
  await cap.card('SOCD mode');
  await cap.click('a[data-route="/settings"]', { move: 380 });
  await cap.cdp.waitFor('#page-settings:not([hidden])');
  await cap.sleep(240);
  // Only present in gamepad input modes; check once the page is showing.
  const visible = await cap.eval(`(() => {
    const el = document.getElementById('socd-mode');
    return !!el && el.offsetParent !== null;
  })()`);
  if (!visible) {
    await cap.cardHide();
    await cap.click('a[data-route="/layout"]', { move: 380 });
    await cap.cdp.waitFor('#page-layout:not([hidden])');
    return;
  }
  await cap.scrollIntoView('#input-section');
  // Native select: the dropdown itself is browser UI and never appears in the
  // recording, so the cursor clicks it and the value changes.
  await cap.click('#socd-mode', { move: 380 });
  await cap.sleep(180);
  await cap.eval(`(() => {
    const select = document.getElementById('socd-mode');
    select.value = '2';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  // Hold long enough that the new value is readable while the card is up.
  await cap.sleep(1000);
  await cap.cardHide();

  await cap.click('a[data-route="/layout"]', { move: 380 });
  await cap.cdp.waitFor('#page-layout:not([hidden])');
  await cap.sleep(200);
}

// Show one effect that is not the board's default before landing on the mode
// the clip ends in. Rain is dropped on purpose: it needs a couple of seconds to
// show a drop, which the 15s listing cut cannot afford; Fire reads instantly.
async function showModeTour(cap, cut) {
  await cap.card('Switch LED modes');
  // Rain only in the full cut: on two-LED boards it reads as "mostly off".
  if (cut === 'full') {
    await setLedMode(cap, '5');
    await cap.sleep(1200);
  }
  await setLedMode(cap, '6');
  await cap.sleep(900);
  await cap.cardHide();
}

// Drag the speed to the top, hold so the fast cycle reads, then drop it right
// down and hold again so the slow drift is just as obvious.
async function showSpeed(cap) {
  await cap.card('LED effect speed');
  await dragSlider(cap, '#led-speed', 0.55, 0.97, 500);
  await cap.sleep(700);
  await dragSlider(cap, '#led-speed', 0.97, 0.10, 500);
  await cap.sleep(800);
  await cap.cardHide();
}

// Give one key a colour, then click the same LED to dismiss the popover.
async function showKeyColor(cap, leds) {
  if (!leds.length) return;
  await cap.card('Per-key LED color');
  const led = leds[0];

  // Open the app's per-key popover, then the colour chooser behind the Normal
  // swatch. The chooser is a capture-only stand-in for the OS dialog, which
  // headless Chromium never paints; picking a swatch writes the app's own
  // colour input, so the LED really does change.
  await cap.click(`#${led}`, { move: 400 });
  await cap.sleep(350);
  const current = await cap.eval(
    "(document.querySelector('.led-popover input[type=color]') || {}).value || '#ffffff'",
  );
  await cap.click('.led-popover .led-color-btn', { move: 360 });
  await cap.sleep(180);
  await cap.pickerOpen({
    at: '.led-popover .led-color-btn',
    target: '.led-popover input[type=color]',
    value: current,
  });
  await cap.sleep(260);
  await cap.pickerSwatch('#3ec7d8', { move: 420 });
  await cap.sleep(600);

  // Clicking the same LED toggles the popover closed.
  await cap.click(`#${led}`, { move: 260, settle: 450 });
  await cap.cardHide();
}

async function setLedMode(cap, value) {
  await cap.click('#led-mode', { move: 420 });
  await cap.eval(`(() => {
    const select = document.getElementById('led-mode');
    select.value = ${JSON.stringify(value)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
  await cap.sleep(250);
}

// ---------------------------------------------------------------- helpers
async function boxOf(cap, selector) {
  return JSON.parse(await cap.eval(`JSON.stringify((() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return null;
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })())`));
}

async function dragSlider(cap, selector, fromFraction, toFraction, ms) {
  const box = JSON.parse(await cap.eval(`JSON.stringify((() => {
    // #led-speed is the flex container; the pill itself is the slider.
    const el = document.querySelector(${JSON.stringify(selector)} + ' .pill-slider')
      || document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  })())`));
  if (!box) throw new Error(`No slider for ${selector}`);
  const y = box.y + box.h / 2;
  await cap.drag(
    box.x + box.w * fromFraction, y,
    box.x + box.w * toFraction, y,
    { ms },
  );
}
