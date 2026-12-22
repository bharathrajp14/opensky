// The bar at rest. It only grows when there is something to show.
const compact = { width: 240, height: 42 };
const gap = 7;
const overlap = (a, b) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

function cornerBounds(area, size, corner) {
  const { width, height } = size;
  const right = corner % 2 === 0;
  const bottom = corner >= 2;
  const marginX = Math.min(gap, (area.width - width) / 2);
  const marginY = Math.min(gap, (area.height - height) / 2);
  return {
    x: Math.round(area.x + (right ? area.width - width - marginX : marginX)),
    y: Math.round(area.y + (bottom ? area.height - height - marginY : marginY)),
    width,
    height,
  };
}

function chooseCorner(area, size, avoid) {
  // Allow for a streamed reply to grow to its scrolling height.
  const estimate = {
    width: size.width,
    height: Math.min(area.height, Math.max(size.height, 324)),
  };
  let best = 0,
    least = Infinity;
  for (let corner = 0; corner < 4; corner++) {
    const bounds = cornerBounds(area, estimate, corner);
    const covered = avoid.reduce((sum, rect) => sum + overlap(bounds, rect), 0);
    if (covered < least) {
      best = corner;
      least = covered;
    }
  }
  return best;
}

// Keep the bar's top center as its anchor. A panel that grows near a
// display edge may have to shift, but closing it should undo that shift.
// Dragging either size establishes a new anchor on the current display.
class BarBounds {
  // At fractional scale Electron can report a larger size than we set.
  fit(screen, current, size = this.last ?? current, context = this.context) {
    const { bounds, workArea } = screen.getDisplayMatching(current);
    // Electron can return a display even when the bar's screen is gone.
    if (
      current.x + current.width <= bounds.x ||
      current.y + current.height <= bounds.y ||
      current.x >= bounds.x + bounds.width ||
      current.y >= bounds.y + bounds.height
    )
      return this.place(
        screen.getPrimaryDisplay().workArea,
        null,
        size,
        context,
      );
    return this.place(workArea, current, size, context);
  }

  // Where the bar hangs, for a sheet that should line up with it.
  anchor() {
    return this.last && { center: this.center, top: this.last.y };
  }

  place(area, current, size = compact, context = null) {
    const within = (value, low, high) =>
      Math.min(high, Math.max(low, Math.ceil(value)));
    const width = within(size.width, 180, Math.min(area.width, 480));
    const height = within(size.height, compact.height, area.height - 24);
    if (!current) {
      this.center = area.x + area.width / 2;
      this.top = area.y + gap;
      this.manual = false;
      this.corner = undefined;
    } else if (
      !this.last ||
      Math.abs(current.x - this.last.x) > 1 ||
      Math.abs(current.y - this.last.y) > 1
    ) {
      this.center = current.x + (this.last?.width ?? current.width) / 2;
      this.top = current.y;
      this.manual = true;
    }
    this.context = context;
    if (context && !this.manual) {
      const dimensions = { width, height };
      this.corner ??= chooseCorner(area, dimensions, context.avoid);
      this.last = cornerBounds(area, dimensions, this.corner);
      return this.last;
    }
    this.corner = undefined;
    const x = Math.max(
      area.x,
      Math.min(
        Math.round(this.center - width / 2),
        area.x + area.width - width,
      ),
    );
    const y = Math.max(
      area.y,
      Math.min(this.top, area.y + area.height - height),
    );
    this.last = { x, y, width, height };
    return this.last;
  }
}
// The Dock or the taskbar took or gave back some room, for example for the icon
// of an app that just opened. Nothing on the display moved, so clicks still
// land where they should.
const onlyRoom = (metrics) =>
  Array.isArray(metrics) &&
  metrics.length > 0 &&
  metrics.every((metric) => metric === "workArea");

// macOS can report an HDR change without naming a changed metric. Compare
// the actual layout, including the primary display, before trusting that.
function geometry({ bounds, scaleFactor, rotation }) {
  const { x, y, width, height } = bounds;
  if (
    ![x, y, width, height, scaleFactor, rotation].every(Number.isFinite) ||
    width <= 0 ||
    height <= 0 ||
    scaleFactor <= 0
  )
    return null;
  return [x, y, width, height, scaleFactor, rotation].join(",");
}

function layout(screen) {
  try {
    const primary = screen.getPrimaryDisplay();
    const displays = new Map();
    for (const display of screen.getAllDisplays()) {
      const { id } = display;
      const frame = geometry(display);
      if (
        !frame ||
        !Number.isSafeInteger(id) ||
        id === -1 ||
        id === -10 ||
        displays.has(id)
      )
        return null;
      displays.set(id, frame);
    }
    if (displays.get(primary.id) !== geometry(primary)) return null;
    return { primary: primary.id, displays };
  } catch {
    return null;
  }
}

function watchDisplays(screen, mac) {
  let previous = mac && layout(screen);
  return (display, metrics) => {
    if (!mac) return onlyRoom(metrics);
    const before = previous;
    const after = (previous = layout(screen));
    if (
      !Array.isArray(metrics) ||
      (metrics.length && !onlyRoom(metrics)) ||
      !before ||
      !after ||
      before.primary !== after.primary ||
      before.displays.size !== after.displays.size ||
      !display?.bounds ||
      after.displays.get(display.id) !== geometry(display)
    )
      return false;
    for (const [id, frame] of before.displays)
      if (after.displays.get(id) !== frame) return false;
    return true;
  };
}
module.exports = { compact, BarBounds, onlyRoom, watchDisplays };
