/* RoadHouse "Worth it? in 5 seconds" — offer check with true
   profit per mile. Additive injected script, bundle untouched —
   same pattern as trips.js / sharing.js.

   Implements the APPROVED spec (Hive Mind R&D note #81,
   "SPEC (Approved): RoadHouse — 'Worth it? in 5 seconds' offer
   check with true profit per mile", approved by Jeramy
   2027-01-02 as-is, all four open questions answered: no
   defaults for cost per mile or minimums, entry point on the
   home screen AND the mileage screen, saved checks are
   manual-save only).

   Hard rules from the spec, enforced here:
   - ALL data stays on the driver's phone: settings and saved
     checks live in localStorage only; this file makes ZERO
     network calls and works fully offline / in airplane mode.
   - It never contacts, logs into, scrapes, or reads any other
     app or platform. Input is manual only.
   - It never promises earnings: every result is an estimate
     from figures the driver entered, labelled with the spec's
     exact estimate wording.
   - No default cost per mile, no default verdict minimums, and
     no borrowed benchmark presented as the driver's cost or
     target. The verdict is judged only against the driver's
     own saved minimums, and never instructs the driver to take
     or skip an offer.
   - No location tracking is started by this feature.

   Structure mirrors trip-engine.js: a pure core (no DOM, no
   storage) exposed as window.WorthItCore and require()-able in
   Node for test-worth-it.mjs, plus the browser UI below it. */
(function (global) {
  "use strict";

  /* ================= pure core ================= */

  var ESTIMATE_LABEL = "Estimated net, before tax, based on the figures you entered. Costs you did not enter are not included.";
  var ESTIMATE_WORDING = "Estimated, based on the figures you entered. This is not a promise of earnings.";
  var SAFETY_LINE = "Use when parked or stopped — not while driving.";
  var NO_HOURLY_REASON = "Add total time to see net per hour.";

  function isBlank(v) {
    return v === null || v === undefined || (typeof v === "string" && v.trim() === "");
  }
  /* Parse one raw field: {blank:true} | {value:n} | {invalid:true} */
  function parseField(v) {
    if (isBlank(v)) return { blank: true };
    var n = typeof v === "number" ? v : Number(String(v).trim());
    if (!isFinite(n)) return { invalid: true };
    return { value: n };
  }
  function round2(n) { return Math.round(n * 100) / 100; }

  /* computeCheck(input) — the spec's Sections 2–6 as data.
     input (raw values; numbers, strings, or null):
       pay, miles            the two required money/mile fields
       pickupSeparate        bool: miles field excludes pickup
       pickupMiles           pickup miles when pickupSeparate
       waits                 array of per-stop wait minutes
                             (one entry per stop; blank = unknown)
       totalTimeMin          driving/active minutes excl. wait
       tolls, tollReimbursed toll dollars; reimbursed = shown,
                             not subtracted
       stops                 stop count (>= 1)
       partialFirstStop      bool: figures are first-stop only
       cpm, cpmSource        effective cost per mile and where it
                             came from: "saved" | "oneoff" | "check"
       minPerMile, minPerHour  the driver's own minimums (or null)
       proceedWithoutWait    true after the Step 5 prompt choice
     returns one of:
       { ok:false, errors:[{field,message}] }
       { ok:false, cpmMissing:true }
       { ok:false, needsWaitPrompt:true }
       { ok:true, ...figures, verdict, flags }                */
  function computeCheck(input) {
    input = input || {};
    var errors = [];
    function err(field, message) { errors.push({ field: field, message: message }); }

    var pay = parseField(input.pay);
    if (pay.blank) err("pay", "Enter the offer pay.");
    else if (pay.invalid || pay.value <= 0) err("pay", "Offer pay must be more than 0.");

    var milesF = parseField(input.miles);
    if (milesF.blank) err("miles", "Enter the total miles.");
    else if (milesF.invalid || milesF.value <= 0) err("miles", "Total miles must be more than 0.");

    var pickupSeparate = !!input.pickupSeparate;
    var pickup = parseField(input.pickupMiles);
    var pickupVal = 0;
    if (pickupSeparate && !pickup.blank) {
      if (pickup.invalid || pickup.value < 0) err("pickupMiles", "Pickup miles cannot be negative.");
      else pickupVal = pickup.value;
    }
    var totalMiles = (!milesF.blank && !milesF.invalid ? milesF.value : 0) + pickupVal;

    var stops = parseField(input.stops);
    var stopCount = (!stops.blank && !stops.invalid && stops.value >= 1) ? Math.floor(stops.value) : 1;

    var waitsIn = Array.isArray(input.waits) ? input.waits : [input.waits];
    var waits = [], waitSum = 0, waitsKnown = true;
    for (var i = 0; i < stopCount; i++) {
      var w = parseField(i < waitsIn.length ? waitsIn[i] : null);
      if (w.blank) { waits.push(null); waitsKnown = false; }
      else if (w.invalid || w.value < 0) { err("wait" + i, "Wait cannot be negative."); waits.push(null); waitsKnown = false; }
      else { waits.push(w.value); waitSum += w.value; }
    }

    var tt = parseField(input.totalTimeMin);
    var totalTimeKnown = false, totalTimeVal = null;
    if (!tt.blank) {
      if (tt.invalid || tt.value < 0) err("totalTime", "Total time cannot be negative.");
      else if (tt.value === 0) err("totalTime", "Total time must be more than 0 — or leave it blank.");
      else { totalTimeKnown = true; totalTimeVal = tt.value; }
    }

    var toll = parseField(input.tolls);
    var tollVal = null;
    if (!toll.blank) {
      if (toll.invalid || toll.value < 0) err("tolls", "Tolls cannot be negative.");
      else tollVal = toll.value;
    }
    var tollReimbursed = !!input.tollReimbursed;

    var minMile = parseField(input.minPerMile);
    var minPerMile = (!minMile.blank && !minMile.invalid && minMile.value > 0) ? minMile.value : null;
    var minHour = parseField(input.minPerHour);
    var minPerHour = (!minHour.blank && !minHour.invalid && minHour.value > 0) ? minHour.value : null;

    if (errors.length) return { ok: false, errors: errors };

    /* Missing CPM blocks the calculation entirely (spec S/T7):
       no verdict, no figures — the UI routes to setup, which
       also offers the labelled one-off CPM. */
    var cpm = parseField(input.cpm);
    if (cpm.blank) return { ok: false, cpmMissing: true };
    if (cpm.invalid || cpm.value <= 0)
      return { ok: false, errors: [{ field: "cpm", message: "Cost per mile must be more than 0." }] };

    /* Step 5: blank wait means UNKNOWN, never silently zero.
       The UI must ask before calculating without it. */
    if (!waitsKnown && !input.proceedWithoutWait)
      return { ok: false, needsWaitPrompt: true };

    var vehicleCost = totalMiles * cpm.value;
    var tollsSubtracted = (tollVal !== null && !tollReimbursed) ? tollVal : 0;
    var estimatedNet = pay.value - vehicleCost - tollsSubtracted;
    var netPerMile = estimatedNet / totalMiles;

    var netPerHour = null, totalKnownMin = null;
    if (totalTimeKnown) {
      /* Hourly INCLUDES waiting: when the wait is unknown the
         entered part (zero if none) is all that can be counted,
         and the result is flagged provisional below. */
      totalKnownMin = totalTimeVal + waitSum;
      if (totalKnownMin > 0) netPerHour = estimatedNet / (totalKnownMin / 60);
    }

    var provisional = !waitsKnown;

    /* Verdict — only against the driver's own minimums, and
       never an instruction (spec Step 6a). */
    var verdict = { label: null, note: null, judged: null };
    var hasMile = minPerMile !== null, hasHour = minPerHour !== null;
    if (!hasMile && !hasHour) {
      verdict.judged = "none";
    } else {
      var mileMet = !hasMile || netPerMile >= minPerMile;
      var hourJudged = hasHour && netPerHour !== null;
      var hourMet = !hourJudged || netPerHour >= minPerHour;
      if (hasHour && !hourJudged && !hasMile) {
        /* Only an hourly minimum, and no hourly figure exists:
           nothing can honestly be judged. */
        verdict.judged = "none";
        verdict.note = "Your net-per-hour minimum could not be judged — total time not entered.";
      } else {
        verdict.label = (mileMet && hourMet) ? "Meets your minimums" : "Below your minimums — see figures";
        verdict.judged = (hasMile && hourJudged) || (hasMile && !hasHour) || hourJudged ? "both" : "one";
        if (hasMile && !hasHour) { verdict.judged = "mile"; verdict.note = "Judged on your net per mile minimum only."; }
        else if (!hasMile && hourJudged) { verdict.judged = "hour"; verdict.note = "Judged on your net per hour minimum only."; }
        else if (hasHour && !hourJudged) { verdict.note = "Your net-per-hour minimum could not be judged — total time not entered."; }
        if (provisional && hasHour)
          verdict.label = "Provisional — wait unknown: " + verdict.label;
      }
    }

    /* Naming lines: any figure not included is named (Step 6e). */
    var flags = [];
    if (!waitsKnown) {
      if (waitSum > 0) flags.push("Wait partly entered — only " + waitSum + " min counted. Your real hourly rate will be lower if the other stops take longer.");
      else if (netPerHour !== null) flags.push("Wait not included — your real hourly rate will be lower if you wait.");
      else flags.push("Wait not included");
    }
    if (tollVal === null) flags.push("Tolls not included");
    else if (tollReimbursed) flags.push("Toll entered, not subtracted — marked reimbursed");
    if (!totalTimeKnown) flags.push("Total time not entered");
    if (input.partialFirstStop && stopCount > 1) flags.push("Partial — first stop only figures entered");
    if (input.cpmSource === "oneoff") flags.push("one-off cost per mile, not saved");

    return {
      ok: true,
      provisional: provisional,
      pay: pay.value,
      milesField: milesF.value,
      pickupSeparate: pickupSeparate,
      pickupMiles: pickupSeparate ? pickupVal : null,
      totalMiles: totalMiles,
      stops: stopCount,
      waits: waits,
      waitSum: waitSum,
      waitsKnown: waitsKnown,
      totalTimeMin: totalTimeKnown ? totalTimeVal : null,
      totalKnownMin: totalKnownMin,
      tolls: tollVal,
      tollReimbursed: tollReimbursed,
      tollsSubtracted: tollsSubtracted,
      cpm: cpm.value,
      cpmSource: input.cpmSource || "saved",
      minPerMile: minPerMile,
      minPerHour: minPerHour,
      vehicleCost: vehicleCost,
      estimatedNet: estimatedNet,
      netPerMile: netPerMile,
      netPerHour: netPerHour,
      netPerHourMissingReason: netPerHour === null ? NO_HOURLY_REASON : null,
      verdict: verdict,
      flags: flags
    };
  }

  var core = {
    computeCheck: computeCheck,
    parseField: parseField,
    round2: round2,
    ESTIMATE_LABEL: ESTIMATE_LABEL,
    ESTIMATE_WORDING: ESTIMATE_WORDING,
    SAFETY_LINE: SAFETY_LINE,
    NO_HOURLY_REASON: NO_HOURLY_REASON
  };
  global.WorthItCore = core;
  if (typeof module !== "undefined" && module.exports) module.exports = core;

  /* ================= browser UI ================= */
  if (typeof document === "undefined") return;

  var SETTINGS_KEY = "roadhouse.worthit.settings.v1";
  var CHECKS_KEY = "roadhouse.worthit.checks.v1";

  function lsJson(k, dflt) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : dflt; } catch (e) { return dflt; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }

  function loadSettings() {
    var s = lsJson(SETTINGS_KEY, null);
    if (!s || typeof s !== "object") s = {};
    return {
      cpm: typeof s.cpm === "number" && s.cpm > 0 ? s.cpm : null,
      minPerMile: typeof s.minPerMile === "number" && s.minPerMile > 0 ? s.minPerMile : null,
      minPerHour: typeof s.minPerHour === "number" && s.minPerHour > 0 ? s.minPerHour : null
    };
  }
  function saveSettings() { lsSet(SETTINGS_KEY, settings); }
  function loadChecks() { var c = lsJson(CHECKS_KEY, []); return Array.isArray(c) ? c : []; }
  function saveChecks() { lsSet(CHECKS_KEY, checks); }

  var settings = loadSettings();
  var checks = loadChecks();

  function blankForm() {
    return {
      pay: "", miles: "", pickupSeparate: false, pickupMiles: "",
      waits: [""], totalTime: "", tolls: "", tollReimbursed: false,
      stops: 1, partialFirstStop: false
    };
  }
  var form = blankForm();
  var errors = {};            // field -> message, from last Check
  var showWaitPrompt = false; // Step 5 prompt is on screen
  var oneOffCpm = null;       // session-only, single check (S4)
  var editingId = null;       // saved check being edited, if any
  var editingCpm = null;      // that check's own saved CPM
  var currentResult = null;   // last computed result on screen
  var resultSaved = false;    // Save button state for currentResult
  var setupNotice = "";
  var panel = null, body = null, panelOpen = false;

  function effectiveCpm() {
    if (editingCpm !== null) return { value: editingCpm, source: "check" };
    if (settings.cpm !== null) return { value: settings.cpm, source: "saved" };
    if (oneOffCpm !== null) return { value: oneOffCpm, source: "oneoff" };
    return { value: null, source: null };
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }
  function fmtMoney(n) {
    var r = round2(n);
    return (r < 0 ? "-$" : "$") + Math.abs(r).toFixed(2);
  }
  function fmtNum(n) { return String(round2(n)); }

  /* ---------- form state <-> DOM ---------- */
  var F = {}; // live field elements while the form view is shown
  function collectForm() {
    if (!F.pay) return;
    form.pay = F.pay.value;
    form.miles = F.miles.value;
    form.pickupSeparate = !!F.pickupSeparate.checked;
    form.pickupMiles = F.pickupMiles ? F.pickupMiles.value : "";
    form.waits = F.waits.map(function (inp) { return inp.value; });
    while (form.waits.length < form.stops) form.waits.push("");
    form.waits.length = form.stops;
    form.totalTime = F.totalTime.value;
    form.tolls = F.tolls.value;
    form.tollReimbursed = !!F.tollReimbursed.checked;
    form.partialFirstStop = F.partialFirstStop ? !!F.partialFirstStop.checked : false;
  }
  function setStops(n) {
    collectForm();
    form.stops = Math.max(1, Math.min(10, n));
    while (form.waits.length < form.stops) form.waits.push("");
    form.waits.length = form.stops;
    if (form.stops === 1) form.partialFirstStop = false;
    renderForm();
  }

  function field(labelText, key, opts) {
    opts = opts || {};
    var wrap = el("div", "rhwi-field");
    var lab = el("label", "rhwi-label", labelText);
    lab.htmlFor = "rhwi-" + key;
    var inp = document.createElement("input");
    inp.id = "rhwi-" + key;
    inp.className = "rhwi-input";
    inp.type = "text";
    inp.setAttribute("inputmode", opts.mode || "decimal");
    inp.setAttribute("aria-label", opts.aria || labelText);
    if (opts.placeholder) inp.placeholder = opts.placeholder;
    inp.value = opts.value;
    wrap.appendChild(lab);
    wrap.appendChild(inp);
    if (opts.help) wrap.appendChild(el("div", "rhwi-help", opts.help));
    if (errors[key]) {
      var e = el("div", "rhwi-err", errors[key]);
      e.setAttribute("role", "alert");
      wrap.appendChild(e);
    }
    F[key] = inp;
    return wrap;
  }
  function checkRow(key, labelText, checked, onChange) {
    var row = el("label", "rhwi-check");
    var inp = document.createElement("input");
    inp.type = "checkbox";
    inp.checked = !!checked;
    inp.setAttribute("aria-label", labelText);
    inp.onchange = onChange;
    row.appendChild(inp);
    row.appendChild(el("span", null, labelText));
    F[key] = inp;
    return row;
  }

  /* ---------- Step 3: the check form ---------- */
  function renderForm() {
    F = {};
    body.innerHTML = "";
    var wrap = el("div");

    if (editingId) {
      var eb = el("div", "rhwi-banner", "Editing a saved check — saving will update that entry and mark it Edited.");
      var cancel = el("button", "rhwi-mini", "Cancel editing");
      cancel.onclick = function () { editingId = null; editingCpm = null; form = blankForm(); errors = {}; renderForm(); };
      eb.appendChild(cancel);
      wrap.appendChild(eb);
    }

    var card = el("div", "rhwi-card");
    card.appendChild(el("div", "rhwi-card-title", "Check an offer"));

    /* Saved CPM line (Setup S5) / setup route when missing. */
    var eff = effectiveCpm();
    var cpmLine = el("div", "rhwi-line");
    if (eff.source === "saved") {
      cpmLine.appendChild(el("span", null, "Your cost per mile: " + fmtMoney(settings.cpm) + "  "));
      var editB = el("button", "rhwi-mini", "Edit");
      editB.setAttribute("aria-label", "Edit cost per mile and minimums");
      editB.onclick = function () { collectForm(); renderSetup("form"); };
      cpmLine.appendChild(editB);
    } else if (eff.source === "check") {
      cpmLine.appendChild(el("span", null, "Cost per mile for this check: " + fmtMoney(editingCpm) + " (saved with the check)"));
    } else if (eff.source === "oneoff") {
      cpmLine.appendChild(el("span", null, "One-off cost per mile: " + fmtMoney(oneOffCpm) + " (not saved)  "));
      var chB = el("button", "rhwi-mini", "Change");
      chB.onclick = function () { collectForm(); renderSetup("form"); };
      cpmLine.appendChild(chB);
    } else {
      cpmLine.appendChild(el("span", null, "No cost per mile set yet — a check needs yours before it can run. "));
      var setB = el("button", "rhwi-mini", "Set up cost per mile");
      setB.onclick = function () { collectForm(); renderSetup("form"); };
      cpmLine.appendChild(setB);
    }
    card.appendChild(cpmLine);

    card.appendChild(field("Offer pay ($)", "pay", { value: form.pay, aria: "Offer pay in dollars" }));
    card.appendChild(field("Total miles", "miles", {
      value: form.miles, aria: "Total miles",
      help: "Include the drive to pickup."
    }));
    card.appendChild(checkRow("pickupSeparate", "Pickup miles not included", form.pickupSeparate, function () {
      collectForm();
      renderForm();
      if (F.pickupMiles) F.pickupMiles.focus();
    }));
    if (form.pickupSeparate) {
      card.appendChild(field("Pickup miles", "pickupMiles", { value: form.pickupMiles, aria: "Pickup miles" }));
    }

    /* Stops stepper — one wait field per stop (Section 6). */
    var stopsRow = el("div", "rhwi-field");
    stopsRow.appendChild(el("div", "rhwi-label", "Stops"));
    var stepper = el("div", "rhwi-stepper");
    var minus = el("button", "rhwi-step-btn", "−");
    minus.setAttribute("aria-label", "One fewer stop");
    minus.onclick = function () { setStops(form.stops - 1); };
    var stopsVal = el("span", "rhwi-step-val", String(form.stops));
    stopsVal.setAttribute("aria-label", "Number of stops");
    var plus = el("button", "rhwi-step-btn", "+");
    plus.setAttribute("aria-label", "One more stop");
    plus.onclick = function () { setStops(form.stops + 1); };
    stepper.appendChild(minus); stepper.appendChild(stopsVal); stepper.appendChild(plus);
    stopsRow.appendChild(stepper);
    card.appendChild(stopsRow);

    F.waits = [];
    for (var i = 0; i < form.stops; i++) {
      var wKey = "wait" + i;
      var wWrap = field(
        form.stops > 1 ? "Expected wait — stop " + (i + 1) + " (minutes)" : "Expected wait at pickup (minutes)",
        wKey, { value: form.waits[i] || "", mode: "numeric", aria: "Expected wait in minutes, stop " + (i + 1) });
      F.waits.push(F[wKey]);
      card.appendChild(wWrap);
    }
    if (form.stops > 1) {
      card.appendChild(checkRow("partialFirstStop", "These figures are first stop only", form.partialFirstStop, function () { collectForm(); }));
    }

    card.appendChild(field("Estimated total time, excluding wait (minutes)", "totalTime", {
      value: form.totalTime, mode: "numeric", aria: "Estimated total time excluding wait, in minutes",
      help: "Driving / active time as shown on the offer, if you know it."
    }));
    card.appendChild(field("Tolls I will pay and not get back ($)", "tolls", { value: form.tolls, aria: "Tolls you will pay and not get back, in dollars" }));
    card.appendChild(checkRow("tollReimbursed", "Toll is reimbursed", form.tollReimbursed, function () { collectForm(); }));

    if (showWaitPrompt) {
      var prompt = el("div", "rhwi-prompt");
      prompt.appendChild(el("div", "rhwi-line strong", "No wait entered — calculate without wait?"));
      var prow = el("div", "rhwi-actions");
      var addW = el("button", "rhwi-btn ghost", "Add wait");
      addW.onclick = function () {
        showWaitPrompt = false;
        renderForm();
        if (F.waits && F.waits[0]) F.waits[0].focus();
      };
      var calcW = el("button", "rhwi-btn accent", "Calculate without wait");
      calcW.onclick = function () { showWaitPrompt = false; runCheck(true); };
      prow.appendChild(addW); prow.appendChild(calcW);
      prompt.appendChild(prow);
      card.appendChild(prompt);
    }

    var checkBtn = el("button", "rhwi-btn accent big", "Check");
    checkBtn.onclick = function () { runCheck(false); };
    card.appendChild(checkBtn);
    wrap.appendChild(card);

    wrap.appendChild(renderSavedList());
    body.appendChild(wrap);
    body.scrollTop = 0;
  }

  function runCheck(proceedWithoutWait) {
    collectForm();
    errors = {};
    var eff = effectiveCpm();
    var res = core.computeCheck({
      pay: form.pay, miles: form.miles,
      pickupSeparate: form.pickupSeparate, pickupMiles: form.pickupMiles,
      waits: form.waits.slice(), totalTimeMin: form.totalTime,
      tolls: form.tolls, tollReimbursed: form.tollReimbursed,
      stops: form.stops, partialFirstStop: form.partialFirstStop,
      cpm: eff.value, cpmSource: eff.source,
      minPerMile: settings.minPerMile, minPerHour: settings.minPerHour,
      proceedWithoutWait: proceedWithoutWait
    });
    if (!res.ok) {
      if (res.cpmMissing) {
        setupNotice = "Enter your cost per mile first — a check cannot run without it. Save it, or use a one-off cost per mile for a single check.";
        renderSetup("form");
        return;
      }
      if (res.needsWaitPrompt) { showWaitPrompt = true; renderForm(); return; }
      (res.errors || []).forEach(function (e) { errors[e.field] = e.message; });
      renderForm();
      return;
    }
    if (eff.source === "oneoff") oneOffCpm = null; // one-off is spent (S4)
    currentResult = res;
    resultSaved = !!editingId; // an edit target is already "saved"
    renderResult(false);
  }

  /* ---------- Setup (spec Section 3: S1–S5) ---------- */
  function renderSetup(returnTo) {
    F = {};
    body.innerHTML = "";
    var wrap = el("div");
    var back = el("button", "rhwi-btn ghost", "← Back to check");
    back.onclick = function () { renderForm(); };
    wrap.appendChild(back);

    var card = el("div", "rhwi-card");
    card.appendChild(el("div", "rhwi-card-title", "Your cost per mile"));
    card.appendChild(el("div", "rhwi-line",
      "Set your own cost per mile. This is your car cost — fuel, wear, repairs — in your own estimate. RoadHouse does not set this for you."));
    if (setupNotice) {
      var n = el("div", "rhwi-banner", setupNotice);
      card.appendChild(n);
      setupNotice = "";
    }
    if (settings.cpm !== null)
      card.appendChild(el("div", "rhwi-line dim", "Saved now: " + fmtMoney(settings.cpm) + " per mile."));
    var cpmInp = document.createElement("input");
    cpmInp.className = "rhwi-input"; cpmInp.type = "text"; cpmInp.setAttribute("inputmode", "decimal");
    cpmInp.setAttribute("aria-label", "Your cost per mile in dollars");
    cpmInp.value = settings.cpm !== null ? String(settings.cpm) : "";
    card.appendChild(cpmInp);
    var cpmErr = el("div", "rhwi-err"); cpmErr.style.display = "none";
    card.appendChild(cpmErr);
    var saveCpm = el("button", "rhwi-btn accent", "Save cost per mile");
    saveCpm.onclick = function () {
      var p = core.parseField(cpmInp.value);
      if (p.blank || p.invalid || p.value <= 0) {
        cpmErr.textContent = "Enter a cost per mile above 0 — empty, zero, and negative are not saved.";
        cpmErr.style.display = "block";
        return;
      }
      settings.cpm = p.value;
      saveSettings();
      renderSetup(returnTo);
    };
    card.appendChild(saveCpm);
    wrap.appendChild(card);

    var mins = el("div", "rhwi-card");
    mins.appendChild(el("div", "rhwi-card-title", "Your minimums (optional)"));
    mins.appendChild(el("div", "rhwi-line",
      "The verdict is judged only against minimums you set yourself. Leave both blank and a check shows your figures with no verdict."));
    var mmInp = document.createElement("input");
    mmInp.className = "rhwi-input"; mmInp.type = "text"; mmInp.setAttribute("inputmode", "decimal");
    mmInp.setAttribute("aria-label", "Minimum net per mile in dollars");
    mmInp.value = settings.minPerMile !== null ? String(settings.minPerMile) : "";
    mins.appendChild(el("label", "rhwi-label", "Minimum net per mile ($)"));
    mins.appendChild(mmInp);
    var mhInp = document.createElement("input");
    mhInp.className = "rhwi-input"; mhInp.type = "text"; mhInp.setAttribute("inputmode", "decimal");
    mhInp.setAttribute("aria-label", "Minimum net per hour in dollars");
    mhInp.value = settings.minPerHour !== null ? String(settings.minPerHour) : "";
    mins.appendChild(el("label", "rhwi-label", "Minimum net per hour ($)"));
    mins.appendChild(mhInp);
    var minErr = el("div", "rhwi-err"); minErr.style.display = "none";
    mins.appendChild(minErr);
    var saveMin = el("button", "rhwi-btn ghost", "Save minimums");
    saveMin.onclick = function () {
      var a = core.parseField(mmInp.value), b = core.parseField(mhInp.value);
      if ((!a.blank && (a.invalid || a.value <= 0)) || (!b.blank && (b.invalid || b.value <= 0))) {
        minErr.textContent = "Minimums must be above 0 — or leave a field blank for none.";
        minErr.style.display = "block";
        return;
      }
      settings.minPerMile = a.blank ? null : a.value;
      settings.minPerHour = b.blank ? null : b.value;
      saveSettings();
      renderSetup(returnTo);
    };
    mins.appendChild(saveMin);
    wrap.appendChild(mins);

    var once = el("div", "rhwi-card");
    once.appendChild(el("div", "rhwi-card-title", "One-off cost per mile"));
    once.appendChild(el("div", "rhwi-line",
      "For a single check, without saving: the result will be labelled “one-off cost per mile, not saved”."));
    var ooInp = document.createElement("input");
    ooInp.className = "rhwi-input"; ooInp.type = "text"; ooInp.setAttribute("inputmode", "decimal");
    ooInp.setAttribute("aria-label", "One-off cost per mile in dollars");
    once.appendChild(ooInp);
    var ooErr = el("div", "rhwi-err"); ooErr.style.display = "none";
    once.appendChild(ooErr);
    var useOnce = el("button", "rhwi-btn ghost", "Use once for my next check");
    useOnce.onclick = function () {
      var p = core.parseField(ooInp.value);
      if (p.blank || p.invalid || p.value <= 0) {
        ooErr.textContent = "Enter a one-off cost per mile above 0.";
        ooErr.style.display = "block";
        return;
      }
      oneOffCpm = p.value;
      renderForm();
    };
    once.appendChild(useOnce);
    wrap.appendChild(once);

    body.appendChild(wrap);
    body.scrollTop = 0;
  }

  /* ---------- Step 6: the result ---------- */
  function breakdownRows(r) {
    var rows = [];
    rows.push(["Offer pay", fmtMoney(r.pay)]);
    if (r.pickupSeparate && r.pickupMiles !== null)
      rows.push(["Miles", fmtNum(r.pickupMiles) + " pickup + " + fmtNum(r.milesField) + " rest of route = " + fmtNum(r.totalMiles) + " total"]);
    else
      rows.push(["Total miles", fmtNum(r.totalMiles)]);
    rows.push(["Your cost per mile", fmtMoney(r.cpm) + (r.cpmSource === "oneoff" ? " (one-off cost per mile, not saved)" : "")]);
    rows.push(["Vehicle cost", fmtMoney(r.vehicleCost)]);
    if (r.tolls === null) rows.push(["Tolls", "not included"]);
    else if (r.tollReimbursed) rows.push(["Tolls", fmtMoney(r.tolls) + " — not subtracted, marked reimbursed"]);
    else rows.push(["Tolls subtracted", fmtMoney(r.tollsSubtracted)]);
    if (r.waitsKnown && r.waitSum === 0) rows.push(["Wait", "Wait entered: 0 min"]);
    else if (r.waitsKnown && r.stops > 1) rows.push(["Wait", fmtNum(r.waitSum) + " min total (" + r.waits.map(function (w) { return fmtNum(w); }).join(" + ") + " per stop)"]);
    else if (r.waitsKnown) rows.push(["Wait", fmtNum(r.waitSum) + " min included"]);
    else if (r.waitSum > 0) rows.push(["Wait", fmtNum(r.waitSum) + " min entered (not all stops)"]);
    else rows.push(["Wait", "not included"]);
    if (r.totalTimeMin !== null)
      rows.push(["Total time", fmtNum(r.totalKnownMin) + " min (" + fmtNum(r.totalTimeMin) + " driving" + (r.waitsKnown ? " + " + fmtNum(r.waitSum) + " wait" : "") + ")"]);
    else
      rows.push(["Total time", "not entered"]);
    return rows;
  }

  function renderResult(fromSaved) {
    var r = currentResult;
    F = {};
    body.innerHTML = "";
    var wrap = el("div");
    var card = el("div", "rhwi-card");

    if (r.provisional) card.appendChild(el("div", "rhwi-banner", "Provisional result — the wait was not fully entered."));

    /* (a) verdict line, or figures-only heading */
    if (r.verdict.label) {
      var v = el("div", "rhwi-verdict", r.verdict.label);
      v.setAttribute("aria-label", "Verdict: " + r.verdict.label);
      card.appendChild(v);
    } else {
      card.appendChild(el("div", "rhwi-verdict", "Your figures"));
      var setLink = el("button", "rhwi-mini", "Set your minimums to get a verdict");
      setLink.onclick = function () { renderSetup("result"); };
      card.appendChild(setLink);
    }
    if (r.verdict.note) card.appendChild(el("div", "rhwi-line dim", r.verdict.note));

    /* (b)–(d) the figures */
    var big = el("div", "rhwi-fig");
    big.appendChild(el("div", "rhwi-fig-k", "Estimated net"));
    big.appendChild(el("div", "rhwi-fig-v", fmtMoney(r.estimatedNet)));
    big.appendChild(el("div", "rhwi-line dim", core.ESTIMATE_LABEL));
    card.appendChild(big);
    var grid = el("div", "rhwi-grid");
    var g1 = el("div", "rhwi-stat");
    g1.appendChild(el("div", "rhwi-fig-k", "Net per mile"));
    g1.appendChild(el("div", "rhwi-fig-v sm", fmtMoney(r.netPerMile)));
    grid.appendChild(g1);
    var g2 = el("div", "rhwi-stat");
    g2.appendChild(el("div", "rhwi-fig-k", "Net per hour" + (r.netPerHour !== null ? " (incl. wait)" : "")));
    g2.appendChild(el("div", "rhwi-fig-v sm", r.netPerHour !== null ? fmtMoney(r.netPerHour) : "—"));
    if (r.netPerHour === null) g2.appendChild(el("div", "rhwi-line dim", r.netPerHourMissingReason));
    grid.appendChild(g2);
    card.appendChild(grid);

    /* (e) breakdown */
    var bd = el("div", "rhwi-break");
    breakdownRows(r).forEach(function (row) {
      var line = el("div", "rhwi-brow");
      line.appendChild(el("span", "rhwi-bk", row[0]));
      line.appendChild(el("span", "rhwi-bv", row[1]));
      bd.appendChild(line);
    });
    r.flags.forEach(function (f) { bd.appendChild(el("div", "rhwi-line dim", f)); });
    card.appendChild(bd);

    /* (f) mandatory estimate wording */
    card.appendChild(el("div", "rhwi-wording", core.ESTIMATE_WORDING));

    /* Step 7 actions */
    var actions = el("div", "rhwi-actions col");
    var editB = el("button", "rhwi-btn ghost", "Edit figures");
    editB.onclick = function () { renderForm(); };
    actions.appendChild(editB);
    var saveB = el("button", "rhwi-btn accent", resultSaved ? "Saved" : "Save check");
    saveB.disabled = !!resultSaved;
    saveB.onclick = function () { saveCurrentCheck(); saveB.textContent = "Saved"; saveB.disabled = true; resultSaved = true; };
    actions.appendChild(saveB);
    var doneB = el("button", "rhwi-btn ghost", "Done");
    doneB.onclick = function () {
      form = blankForm(); errors = {}; currentResult = null;
      editingId = null; editingCpm = null;
      renderForm();
    };
    actions.appendChild(doneB);
    if (fromSaved && editingId) {
      var delB = el("button", "rhwi-btn danger", "Delete this check");
      delB.onclick = function () {
        deleteCheck(editingId);
        editingId = null; editingCpm = null; currentResult = null;
        form = blankForm();
        renderForm();
      };
      actions.appendChild(delB);
    }
    card.appendChild(actions);
    wrap.appendChild(card);
    body.appendChild(wrap);
    body.scrollTop = 0;
  }

  /* ---------- saved checks (Step 7/8, manual-save only) ---------- */
  function formSnapshot() {
    return {
      pay: form.pay, miles: form.miles, pickupSeparate: form.pickupSeparate,
      pickupMiles: form.pickupMiles, waits: form.waits.slice(),
      totalTime: form.totalTime, tolls: form.tolls,
      tollReimbursed: form.tollReimbursed, stops: form.stops,
      partialFirstStop: form.partialFirstStop
    };
  }
  function saveCurrentCheck() {
    var now = new Date().toISOString();
    if (editingId) {
      for (var i = 0; i < checks.length; i++) {
        if (checks[i].id === editingId) {
          checks[i].form = formSnapshot();
          checks[i].result = currentResult;
          checks[i].savedAt = now;
          checks[i].edited = true;
          break;
        }
      }
    } else {
      checks.unshift({
        id: "c" + Date.now() + "-" + checks.length,
        savedAt: now, edited: false,
        form: formSnapshot(), result: currentResult
      });
    }
    saveChecks();
  }
  function deleteCheck(id) {
    checks = checks.filter(function (c) { return c.id !== id; });
    saveChecks();
  }
  function openSavedCheck(c) {
    form = {
      pay: c.form.pay, miles: c.form.miles, pickupSeparate: !!c.form.pickupSeparate,
      pickupMiles: c.form.pickupMiles, waits: (c.form.waits || [""]).slice(),
      totalTime: c.form.totalTime, tolls: c.form.tolls,
      tollReimbursed: !!c.form.tollReimbursed, stops: c.form.stops || 1,
      partialFirstStop: !!c.form.partialFirstStop
    };
    errors = {};
    editingId = c.id;
    editingCpm = c.result && typeof c.result.cpm === "number" ? c.result.cpm : null;
    currentResult = c.result;
    resultSaved = true;
    renderResult(true);
  }
  function renderSavedList() {
    var card = el("div", "rhwi-card");
    card.appendChild(el("div", "rhwi-card-title", "Saved checks"));
    if (!checks.length) {
      card.appendChild(el("div", "rhwi-line dim", "None yet. Saving is always your choice — checks are never saved automatically, and they never leave this phone."));
      return card;
    }
    checks.forEach(function (c) {
      var r = c.result || {};
      var row = el("div", "rhwi-saved");
      var when = c.savedAt ? new Date(c.savedAt).toLocaleString() : "";
      var main = el("div", "rhwi-saved-main",
        fmtMoney(r.estimatedNet || 0) + " · " + fmtMoney(r.netPerMile || 0) + "/mi · " +
        (r.netPerHour !== null && r.netPerHour !== undefined ? fmtMoney(r.netPerHour) + "/hr" : "—"));
      row.appendChild(main);
      var sub = when + (c.edited ? " · Edited" : "") + (r.provisional ? " · Provisional" : "");
      row.appendChild(el("div", "rhwi-line dim", sub));
      var acts = el("div", "rhwi-actions");
      var open = el("button", "rhwi-mini", "Open");
      open.setAttribute("aria-label", "Open saved check from " + when);
      open.onclick = function () { openSavedCheck(c); };
      var del = el("button", "rhwi-mini danger", "Delete");
      del.setAttribute("aria-label", "Delete saved check from " + when);
      del.onclick = function () {
        if (editingId === c.id) { editingId = null; editingCpm = null; }
        deleteCheck(c.id);
        renderForm();
      };
      acts.appendChild(open); acts.appendChild(del);
      row.appendChild(acts);
      card.appendChild(row);
    });
    return card;
  }

  /* ---------- mount: pill (home) + sheet + Trips entry ---------- */
  function openPanel() {
    panel.style.display = "block";
    panelOpen = true;
    if (currentResult) renderResult(!!editingId);
    else renderForm();
  }
  function closePanel() {
    panel.style.display = "none";
    panelOpen = false;
  }

  /* Second entry point (spec Step 1): a "Worth it?" button on
     the mileage / per-mile screen — in this staged build that
     screen is the Trips panel, so the button is injected at the
     top of its body whenever it renders. trips.js is untouched;
     the observer simply re-adds the card after each render. */
  function injectTripsButton() {
    var tb = document.getElementById("rht-body");
    if (!tb || document.getElementById("rhwi-trips-card")) return;
    var card = el("div", "rhwi-trips-card");
    card.id = "rhwi-trips-card";
    card.appendChild(el("div", "rhwi-line", "Got an offer? Check what it really pays after your miles, your cost per mile, and waiting."));
    var b = el("button", "rhwi-btn accent", "Worth it?");
    b.setAttribute("aria-label", "Worth it? Open the offer check");
    b.onclick = function () { openPanel(); };
    card.appendChild(b);
    tb.insertBefore(card, tb.firstChild);
  }

  function mount() {
    var css = document.createElement("style");
    css.textContent =
      "#rhwi-pill{position:fixed;right:12px;bottom:288px;z-index:9998;padding:10px 14px;border:0;border-radius:999px;background:var(--accent,#ffb02e);color:var(--accent-ink,#1a1408);font-size:15px;font-weight:600;box-shadow:0 2px 8px rgba(0,0,0,.4);cursor:pointer}" +
      "#rhwi-panel{position:fixed;inset:0;z-index:10002;background:var(--bg,#14161a);color:var(--text,#f3ead8);overflow:auto;display:none;font:400 15px/1.45 system-ui,sans-serif}" +
      "#rhwi-head{position:sticky;top:0;padding:12px 16px 10px;background:var(--surface,#1f232a);border-bottom:1px solid var(--border,#343a44);z-index:2}" +
      "#rhwi-headrow{display:flex;justify-content:space-between;align-items:center}" +
      "#rhwi-head .t{font-family:Oswald,system-ui,sans-serif;font-size:20px;font-weight:600;letter-spacing:.4px}" +
      "#rhwi-safety{margin-top:4px;font-size:13px;color:var(--accent,#ffb02e);font-weight:600}" +
      "#rhwi-close{background:none;border:0;color:var(--text,#f3ead8);font-size:24px;cursor:pointer;padding:4px 8px}" +
      "#rhwi-body{padding:14px 14px 40px;max-width:720px;margin:0 auto}" +
      ".rhwi-card{background:var(--surface,#1f232a);border:1px solid var(--border,#343a44);border-radius:10px;padding:14px;margin-bottom:12px}" +
      ".rhwi-card-title{font-family:Oswald,system-ui,sans-serif;font-size:16px;font-weight:600;margin-bottom:8px}" +
      ".rhwi-line{font-size:14px;line-height:1.45}" +
      ".rhwi-line.dim{color:var(--dim,#a89a83)}" +
      ".rhwi-line.strong{font-weight:700}" +
      ".rhwi-banner{background:var(--surface-2,#262b33);border:1px solid var(--accent,#ffb02e);border-radius:8px;padding:10px 12px;margin-bottom:10px;font-size:14px}" +
      ".rhwi-field{margin-top:12px}" +
      ".rhwi-label{display:block;font-size:13px;font-weight:600;color:var(--dim,#a89a83);margin-bottom:4px}" +
      ".rhwi-input{display:block;width:100%;box-sizing:border-box;padding:12px;border-radius:8px;border:1px solid var(--border,#343a44);background:var(--surface-2,#262b33);color:var(--text,#f3ead8);font-size:17px;min-height:48px}" +
      ".rhwi-help{font-size:13px;color:var(--dim,#a89a83);margin-top:4px}" +
      ".rhwi-err{color:var(--warn,#e5484d);font-size:13px;margin-top:4px;font-weight:600}" +
      ".rhwi-check{display:flex;align-items:center;gap:10px;margin-top:12px;font-size:15px;cursor:pointer;min-height:44px}" +
      ".rhwi-check input{width:22px;height:22px}" +
      ".rhwi-stepper{display:flex;align-items:center;gap:14px}" +
      ".rhwi-step-btn{width:44px;height:44px;border-radius:8px;border:1px solid var(--border,#343a44);background:var(--surface-2,#262b33);color:var(--text,#f3ead8);font-size:22px;cursor:pointer}" +
      ".rhwi-step-val{font-size:17px;font-weight:700;min-width:24px;text-align:center}" +
      ".rhwi-btn{display:block;width:100%;margin:8px 0;padding:12px;border-radius:10px;font-size:15px;min-height:48px;cursor:pointer;border:1px solid var(--border,#343a44)}" +
      ".rhwi-btn.accent{background:var(--accent,#ffb02e);color:var(--accent-ink,#1a1408);border-color:var(--accent,#ffb02e);font-weight:700}" +
      ".rhwi-btn.ghost{background:var(--surface-2,#262b33);color:var(--text,#f3ead8)}" +
      ".rhwi-btn.danger{background:none;color:var(--warn,#e5484d);border-color:var(--warn,#e5484d)}" +
      ".rhwi-btn.big{font-size:17px;min-height:52px;margin-top:16px}" +
      ".rhwi-btn:disabled{opacity:.55;cursor:default}" +
      ".rhwi-mini{margin-top:6px;padding:7px 12px;border-radius:8px;border:1px solid var(--accent,#ffb02e);background:none;color:var(--accent,#ffb02e);font-size:13px;min-height:36px;cursor:pointer}" +
      ".rhwi-mini.danger{border-color:var(--warn,#e5484d);color:var(--warn,#e5484d)}" +
      ".rhwi-prompt{margin-top:14px;border:1px solid var(--accent,#ffb02e);border-radius:10px;padding:12px;background:var(--surface-2,#262b33)}" +
      ".rhwi-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}" +
      ".rhwi-actions.col{flex-direction:column}" +
      ".rhwi-actions .rhwi-btn{margin:0}" +
      ".rhwi-actions.col .rhwi-btn{width:100%}" +
      ".rhwi-verdict{font-family:Oswald,system-ui,sans-serif;font-size:21px;font-weight:700;line-height:1.3;margin-bottom:6px}" +
      ".rhwi-fig{margin-top:10px}" +
      ".rhwi-fig-k{font-size:11px;text-transform:uppercase;color:var(--dim,#a89a83)}" +
      ".rhwi-fig-v{font-size:30px;font-weight:700;margin:2px 0}" +
      ".rhwi-fig-v.sm{font-size:21px}" +
      ".rhwi-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:12px}" +
      ".rhwi-stat{background:var(--surface-2,#262b33);border:1px solid var(--border,#343a44);border-radius:10px;padding:10px}" +
      ".rhwi-break{margin-top:14px;border-top:1px solid var(--border,#343a44);padding-top:10px}" +
      ".rhwi-brow{display:flex;justify-content:space-between;gap:12px;padding:5px 0;font-size:14px}" +
      ".rhwi-bk{color:var(--dim,#a89a83)}" +
      ".rhwi-bv{font-weight:600;text-align:right}" +
      ".rhwi-wording{margin-top:12px;font-size:13px;color:var(--dim,#a89a83);font-style:italic}" +
      ".rhwi-saved{padding:10px 0;border-bottom:1px solid var(--border,#343a44)}" +
      ".rhwi-saved:last-child{border-bottom:0}" +
      ".rhwi-saved-main{font-size:15px;font-weight:600}" +
      ".rhwi-trips-card{background:var(--surface,#1f232a);border:1px solid var(--accent,#ffb02e);border-radius:10px;padding:14px;margin-bottom:12px}" +
      ".rhwi-trips-card .rhwi-btn{margin-bottom:0}";
    document.head.appendChild(css);

    var pill = el("button", null, "Worth it?");
    pill.id = "rhwi-pill";
    pill.setAttribute("aria-label", "Worth it? Offer check with true profit per mile");
    pill.onclick = function () {
      if (panelOpen) closePanel(); else openPanel();
    };
    document.body.appendChild(pill);

    panel = el("div"); panel.id = "rhwi-panel";
    var head = el("div"); head.id = "rhwi-head";
    var headRow = el("div"); headRow.id = "rhwi-headrow";
    headRow.appendChild(el("div", "t", "Worth it?"));
    var x = el("button", null, "✕"); x.id = "rhwi-close";
    x.setAttribute("aria-label", "Close Worth it");
    x.onclick = closePanel;
    headRow.appendChild(x);
    head.appendChild(headRow);
    var safety = el("div", null, core.SAFETY_LINE);
    safety.id = "rhwi-safety";
    head.appendChild(safety);
    body = el("div"); body.id = "rhwi-body";
    panel.appendChild(head); panel.appendChild(body);
    document.body.appendChild(panel);

    injectTripsButton();
    if (typeof MutationObserver !== "undefined") {
      var mo = new MutationObserver(function () { injectTripsButton(); });
      mo.observe(document.body, { childList: true, subtree: true });
    }
  }

  global.RoadHouseWorthIt = { open: openPanel, close: closePanel, core: core };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
})(typeof window !== "undefined" ? window : globalThis);
