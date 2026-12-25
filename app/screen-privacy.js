// Windows titles are local hints only. Never attach a title to an error or frame.
function privateTitle(title) {
  return (
    /\.env\b/i.test(title) ||
    /(?:^|[^\p{L}\p{N}])(?:recovery[\s_-]*(?:codes?|keys?|phrases?)|backup[\s_-]*codes?|seed[\s_-]*phrases?|private[\s_-]*keys?|api[\s_-]*keys?|passwords?|1password|bitwarden|keepass(?:xc)?|lastpass|dashlane)(?:$|[^\p{L}\p{N}])/iu.test(
      title,
    )
  );
}
function windowsPrivacy(user) {
  const first = user.func("void *GetTopWindow(void *)");
  const next = user.func("void *GetWindow(void *, uint32_t)");
  const visible = user.func("int IsWindowVisible(void *)");
  const minimized = user.func("int IsIconic(void *)");
  const title = user.func("int GetWindowTextW(void *, void *, int)");
  const buffer = Buffer.alloc(4096);
  return () => {
    const seen = new Set();
    let w = first(null);
    if (!w) return true;
    for (; w; w = next(w, 2)) {
      if (seen.has(w) || seen.size >= 4096) return true;
      seen.add(w);
      if (!visible(w) || minimized(w)) continue;
      const n = title(w, buffer, 2048);
      if (!n) continue;
      const blocked =
        n === 2047 || privateTitle(buffer.toString("utf16le", 0, 2 * n));
      buffer.fill(0, 0, 2 * n);
      if (blocked) return true;
    }
    return false;
  };
}
async function checkedCapture(blocked, read) {
  const check = () => {
    if (blocked())
      throw Error("Paused · Hide sensitive windows, then carry on.");
  };
  check();
  const frame = await read();
  check();
  return frame;
}
module.exports = { privateTitle, windowsPrivacy, checkedCapture };
