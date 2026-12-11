import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { CompactLine, EmptyComponent, FoldableProse, GutteredComponent } from "../src/components.ts";
import { gutterWidth } from "../src/row.ts";
import { fakeTheme, fakeTimers, plain, plainTheme, testPainter } from "../test/test-support.ts";

const theme = fakeTheme();

const painter = testPainter();
// Width/truncation assertions need a theme whose markup costs zero columns.
const widthPainter = testPainter({}, plainTheme());

/** Minimal stub inner component for the gutter wrapper tests. */
function fixedLines(lines: string[], onRender?: (width: number) => void): Component {
  return {
    render(width: number) {
      onRender?.(width);
      return lines;
    },
    invalidate() {},
  };
}

function mouseEvent(over: Partial<TuiMouseEvent> = {}): TuiMouseEvent {
  const type = over.type ?? "click";
  const x = over.x ?? 3;
  const y = over.y ?? 0;
  return {
    type,
    button: over.button ?? (type === "move" ? "none" : "left"),
    x,
    y,
    screenX: over.screenX ?? x,
    screenY: over.screenY ?? y,
    width: over.width ?? 80,
    height: over.height ?? 2,
    shift: false,
    alt: false,
    ctrl: false,
    ...over,
  };
}

describe("CompactLine", () => {
  it("renders exactly one line with the gutter prefix", () => {
    const line = new CompactLine(fakeTimers());
    line.setRow(() => painter.labeled({ glyph: "✓", label: "read", details: "a.ts" }));

    const rendered = line.render(80);
    assert.equal(rendered.length, 1);
    assert.equal(plain(rendered[0]), " ▌ ✓ read a.ts");
  });

  it("renders nothing at all when the resolver hides the row", () => {
    const line = new CompactLine(fakeTimers());
    line.setRow(() => null);
    assert.deepEqual(line.render(80), [], "a hidden row must add zero lines, not a blank one");
  });

  it("re-resolves the row on every render, so /quiet repaints existing rows", () => {
    const line = new CompactLine(fakeTimers());
    let hidden = false;
    line.setRow(() => (hidden ? null : widthPainter.labeled({ label: "read", details: "a.ts" })));

    assert.equal(line.render(80).length, 1);
    hidden = true;
    assert.deepEqual(line.render(80), []);
  });

  it("truncates to the render width, gutter included, at any terminal size", () => {
    const line = new CompactLine(fakeTimers());
    line.setRow(() => widthPainter.labeled({ label: "bash", details: "x".repeat(400) }));

    for (const width of [10, 24, 40, 80, 200]) {
      const rendered = line.render(width);
      assert.equal(rendered.length, 1, `width ${width} must stay one line`);
      assert.ok(
        visibleWidth(rendered[0]) <= width,
        `width ${width}: got ${visibleWidth(rendered[0])} visible columns`,
      );
    }
  });

  it("keeps a narrow render legible instead of dropping the whole row", () => {
    const line = new CompactLine(fakeTimers());
    line.setRow(() => widthPainter.labeled({ label: "read", details: "some/very/long/path/name.ts" }));
    // 12 columns − 3 gutter columns = 9 content columns, ellipsis included.
    assert.equal(plain(line.render(12)[0]), " ▌ read som…");
  });

  it("takes the gutter from the resolved row, so a summary can replace a purple one", () => {
    const line = new CompactLine(fakeTimers());
    line.setRow(() =>
      widthPainter.summary({ done: [{ name: "read", count: 1 }, { name: "think", count: 1 }], failed: [], running: [] }),
    );

    assert.equal(plain(line.render(80)[0]), " ▌ ✓ read ×1, think ×1");
  });

  it("starts at most one ticker and stops it on completion", () => {
    const timers = fakeTimers();
    const line = new CompactLine(timers);
    let repaints = 0;

    line.startTicker(() => repaints++);
    line.startTicker(() => repaints++); // must not register a second interval
    assert.equal(timers.pending(), 1);

    timers.fire();
    assert.equal(repaints, 1);

    line.stopTicker();
    assert.equal(timers.pending(), 0, "a finished row must leave no interval behind");

    timers.fire();
    assert.equal(repaints, 1, "stopped ticker must not repaint again");
  });
});

describe("CompactLine header", () => {
  const click = (y: number) => mouseEvent({ y });

  it("draws the header above the row and routes only a y=0 click to close", () => {
    const calls: boolean[] = [];
    const line = new CompactLine(fakeTimers());
    line.setRow(
      () => ({ ...widthPainter.labeled({ glyph: "✓", label: "read", details: "a.ts" }), header: widthPainter.header() }),
      (onHeader) => (calls.push(onHeader), onHeader),
    );
    assert.deepEqual(line.render(80), ["   ▾ Expanded · click to fold", "", " ▌ ✓ read a.ts"]);
    assert.equal(line.handleMouse(click(0))?.handled, true);
    assert.equal(line.handleMouse(click(1)), undefined, "the blank line falls through to Pi");
    assert.equal(line.handleMouse(click(2)), undefined, "a member row falls through to Pi");
    assert.deepEqual(calls, [true, false, false]);
  });

  it("works without a gutter and with an expanded (wrapped) row below", () => {
    const bare = testPainter({ gutter: false }, plainTheme());
    const line = new CompactLine(fakeTimers());
    line.setRow(() => ({
      ...bare.labeled({ glyph: "✓", label: "bash", details: "x ".repeat(30), wrap: true }),
      header: bare.header(),
    }));
    const lines = line.render(30);
    assert.equal(lines[0], "▾ Expanded · click to fold");
    assert.equal(lines[1], "", "one blank line between header and row");
    assert.ok(lines.length > 3, "header, blank, then several wrapped lines");
    assert.ok(lines.every((l) => visibleWidth(l) <= 30));
  });

  it("draws the ASCII header, in the muted colour, with one blank line below", () => {
    const ascii = testPainter({ glyphStyle: "ascii" }, plainTheme());
    const line = new CompactLine(fakeTimers());
    line.setRow(() => ({ ...ascii.labeled({ glyph: "+", label: "read", details: "a.ts" }), header: ascii.header() }));
    assert.deepEqual(line.render(80), ["   v Expanded - click to fold", "", " | + read a.ts"]);
    const themed = testPainter({}, fakeTheme()).header();
    assert.match(themed.text, /^<muted>▾ Expanded · click to fold<\/muted>$/);
    assert.equal(themed.gutter, "   ", "blank padding of the gutter width, no bar");
    assert.equal(testPainter({ gutter: false }, fakeTheme()).header().gutter, "", "no padding without a gutter");
  });

  it("does not treat y=0 as the header when the last render drew none", () => {
    const line = new CompactLine(fakeTimers());
    line.setRow(() => widthPainter.labeled({ label: "read" }), (onHeader) => onHeader);
    line.render(80);
    assert.equal(line.handleMouse(click(0)), undefined);
  });
});

describe("EmptyComponent", () => {
  it("renders zero lines so collapsed results add no height", () => {
    assert.deepEqual(new EmptyComponent().render(), []);
  });
});

describe("GutteredComponent", () => {
  it("prefixes every inner line and shrinks the inner width by the gutter", () => {
    let innerWidth = 0;
    const wrapper = new GutteredComponent(
      fixedLines(["one", "two", "three"], (width) => (innerWidth = width)),
      painter.outputGutter(),
    );

    const rendered = wrapper.render(60);
    assert.equal(innerWidth, 60 - gutterWidth(plain(painter.outputGutter())));
    assert.deepEqual(rendered.map(plain), [" ▌ one", " ▌ two", " ▌ three"]);
  });

  it("keeps the wrapper stable while the inner component is swapped", () => {
    const wrapper = new GutteredComponent(fixedLines(["old"]), painter.outputGutter());
    wrapper.setInner(fixedLines(["new"]));
    assert.deepEqual(wrapper.render(40).map(plain), [" ▌ new"]);
  });

  it("never asks the inner component for a non-positive width", () => {
    let innerWidth = -1;
    const wrapper = new GutteredComponent(
      fixedLines([""], (width) => (innerWidth = width)),
      painter.outputGutter(),
    );
    wrapper.render(1);
    assert.ok(innerWidth >= 1, `inner width was ${innerWidth}`);
  });

  it("forwards invalidate to the inner component", () => {
    let invalidated = 0;
    const wrapper = new GutteredComponent(
      { render: () => [], invalidate: () => void invalidated++ },
      painter.outputGutter(),
    );
    wrapper.invalidate();
    assert.equal(invalidated, 1);
  });

  it("forwards mouse events inside content with x and width shifted by gutter, ignoring gutter and out-of-bounds events", () => {
    const received: TuiMouseEvent[] = [];
    const inner: Component = {
      render: () => ["line 0", "line 1"],
      invalidate() {},
      handleMouse(event): TuiMouseEventResult | undefined {
        received.push(event);
        return event.y === 0 ? { handled: true } : undefined;
      },
    };
    const wrapper = new GutteredComponent(inner, painter.outputGutter());
    wrapper.render(40);

    // Clicks in the 3-column gutter (x = 0..2), narrow widths (<= gutter), or out of bounds are ignored.
    for (const bad of [
      mouseEvent({ x: 0, width: 40 }),
      mouseEvent({ x: 2, width: 40 }),
      mouseEvent({ x: 40, width: 40 }),
      mouseEvent({ x: 5, y: -1, width: 40 }),
      mouseEvent({ x: 5, y: 2, width: 40 }),
      mouseEvent({ x: 3, width: 3 }),
    ]) {
      assert.equal(wrapper.handleMouse(bad), undefined);
    }
    assert.equal(received.length, 0);

    // Content click forwards with x - 3 and width - 3 while keeping screen coordinates intact.
    const hit = wrapper.handleMouse(mouseEvent({ x: 3, y: 0, screenX: 13, screenY: 5, width: 40 }));
    assert.equal(hit?.handled, true);
    assert.equal(received.length, 1);
    assert.equal(received[0].x, 0);
    assert.equal(received[0].width, 37);
    assert.equal(received[0].screenX, 13);
    assert.equal(received[0].screenY, 5);

    // Non-click events (e.g. hover move) also forward; unhandled returns undefined.
    assert.equal(wrapper.handleMouse(mouseEvent({ x: 8, y: 1, type: "move", width: 40 })), undefined);
    assert.equal(received.length, 2);
    assert.equal(received[1].type, "move");
    assert.equal(received[1].x, 5);

    // Empty gutter passes coordinates unchanged; static inner returns undefined safely.
    const bare = new GutteredComponent(inner, "");
    bare.render(40);
    assert.equal(bare.handleMouse(mouseEvent({ x: 0, width: 40 }))?.handled, true);
    assert.equal(received[2].x, 0);
    assert.equal(received[2].width, 40);

    const staticWrapper = new GutteredComponent(fixedLines(["plain"]), painter.outputGutter());
    assert.equal(staticWrapper.handleMouse(mouseEvent({ x: 5, width: 40 })), undefined);
  });
});

describe("FoldableProse", () => {
  it("draws header + blank line above native output, folds on header clicks, and forwards shifted body events", () => {
    const bare = testPainter({ gutter: false }, plainTheme());
    const foldCalls: boolean[] = [];
    const received: TuiMouseEvent[] = [];
    const inner: Component = {
      render: () => ["line 0", "line 1"],
      invalidate() {},
      handleMouse(event): TuiMouseEventResult | undefined {
        received.push(event);
        return event.y === 0 ? { handled: true } : undefined;
      },
    };
    const prose = new FoldableProse(inner, () => undefined, () => bare.header(), (onHeader) => (foldCalls.push(onHeader), onHeader));
    assert.deepEqual(prose.render(80), ["▾ Expanded · click to fold", "", "line 0", "line 1"]);

    // Header left-click folds; non-left / non-click on header and blank separator are ignored.
    assert.equal(prose.handleMouse(mouseEvent({ y: 0, height: 4 }))?.handled, true);
    assert.equal(prose.handleMouse(mouseEvent({ y: 0, height: 4, type: "move" })), undefined);
    assert.equal(prose.handleMouse(mouseEvent({ y: 0, height: 4, button: "right" })), undefined);
    assert.equal(prose.handleMouse(mouseEvent({ y: 1, height: 4 })), undefined);
    assert.deepEqual(foldCalls, [true]);
    assert.equal(received.length, 0);

    // Body events shift y and height past header + blank line; unhandled events fall through to Pi.
    assert.equal(prose.handleMouse(mouseEvent({ y: 2, height: 4 }))?.handled, true);
    assert.equal(prose.handleMouse(mouseEvent({ y: 3, height: 4 })), undefined);
    assert.deepEqual(received.map((e) => ({ y: e.y, height: e.height })), [
      { y: 0, height: 2 },
      { y: 1, height: 2 },
    ]);

    // Out-of-bounds y does not reach inner; static inner returns undefined safely.
    assert.equal(prose.handleMouse(mouseEvent({ y: -1, height: 4 })), undefined);
    assert.equal(prose.handleMouse(mouseEvent({ y: 4, height: 4 })), undefined);
    assert.equal(received.length, 2);

    const staticProse = new FoldableProse(fixedLines(["native text"]), () => undefined, () => bare.header(), () => true);
    staticProse.render(80);
    assert.equal(staticProse.handleMouse(mouseEvent({ y: 2, height: 3 })), undefined);
  });

  it("forwards mouse events directly without header, and blocks them before render, when folded, or when hidden", () => {
    const received: TuiMouseEvent[] = [];
    const foldCalls: boolean[] = [];
    const inner: Component = {
      render: () => ["code line"],
      invalidate() {},
      handleMouse(event): TuiMouseEventResult {
        received.push(event);
        return { handled: true };
      },
    };

    let state: "native" | "summary" | "hidden" = "native";
    const prose = new FoldableProse(
      inner,
      () => (state === "native" ? undefined : state === "hidden" ? null : widthPainter.labeled({ label: "summary" })),
      () => undefined,
      (onHeader) => (foldCalls.push(onHeader), true),
    );

    // Before first render (hidden): neither folds nor forwards.
    assert.equal(prose.handleMouse(mouseEvent({ y: 0, height: 1 })), undefined);
    assert.equal(foldCalls.length, 0);
    assert.equal(received.length, 0);

    // Native without header: forwards click and move directly.
    prose.render(80);
    assert.equal(prose.handleMouse(mouseEvent({ y: 0, height: 1 }))?.handled, true);
    assert.equal(prose.handleMouse(mouseEvent({ y: 0, height: 1, type: "move" }))?.handled, true);
    assert.equal(received.length, 2);
    assert.equal(received[0].y, 0);
    assert.equal(received[0].height, 1);

    // Folded summary: left-click opens fold, non-left / non-click / out-of-bounds ignored, inner never called.
    state = "summary";
    prose.render(80);
    assert.equal(prose.handleMouse(mouseEvent({ y: 0, height: 1 }))?.handled, true);
    assert.equal(prose.handleMouse(mouseEvent({ y: -1, height: 1 })), undefined);
    assert.equal(prose.handleMouse(mouseEvent({ y: 1, height: 1 })), undefined);
    assert.equal(prose.handleMouse(mouseEvent({ y: 0, height: 1, type: "move" })), undefined);
    assert.equal(prose.handleMouse(mouseEvent({ y: 0, height: 1, button: "right" })), undefined);
    assert.deepEqual(foldCalls, [false]);
    assert.equal(received.length, 2);

    // Hidden: nothing handled, neither fold nor inner called.
    state = "hidden";
    prose.render(80);
    assert.equal(prose.handleMouse(mouseEvent({ y: 0, height: 1 })), undefined);
    assert.deepEqual(foldCalls, [false]);
    assert.equal(received.length, 2);
  });
});

describe("GutteredComponent live gutter updates", () => {
  it("updates gutter prefix, inner width, and mouse x offset via setGutter", () => {
    const received: TuiMouseEvent[] = [];
    const widths: number[] = [];
    const inner: Component = {
      render(width) {
        widths.push(width);
        return ["body"];
      },
      invalidate() {},
      handleMouse(event): TuiMouseEventResult {
        received.push(event);
        return { handled: true };
      },
    };
    const wrapped = new GutteredComponent(inner, " ▌ ");
    assert.deepEqual(wrapped.render(20), [" ▌ body"]);
    assert.equal(widths[0], 17);

    wrapped.setGutter("");
    assert.deepEqual(wrapped.render(20), ["body"]);
    assert.equal(widths[1], 20);
    assert.equal(wrapped.handleMouse(mouseEvent({ x: 0, width: 20 }))?.handled, true);
    assert.equal(received[0].x, 0);
    assert.equal(received[0].width, 20);
  });
});
