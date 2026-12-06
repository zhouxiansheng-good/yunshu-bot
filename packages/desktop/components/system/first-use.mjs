// Admission is synchronous; Cordis owns the child fiber and its asynchronous shutdown.
// Once admitted, a service keeps its handles until normal disposal. Toggling access never deletes data.
export function onFirstUse(wanted, start, watch) {
  let attempted = false, lastWanted = false;
  function reconcile() {
    const active = wanted();
    if (!active) { lastWanted = false; return; }
    if (attempted || lastWanted) return;
    lastWanted = true; // A synchronous failure needs an explicit off→on, not an unrelated change.
    attempted = true; // A nested preference notification must not create a second service.
    try { start(); }
    catch (error) { attempted = false; throw error; }
  }
  const off = watch(reconcile);
  try { reconcile(); }
  catch (error) { off(); throw error; }
  return off;
}
