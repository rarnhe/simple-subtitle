import { shouldUseDarkSubtitleText } from "../core/play";
import type {
  LiveSessionRequest,
  LiveSessionSummary,
  PlayerPort,
  PlayerSnapshot
} from "../ports/player-port";
import { basenamePath } from "../shared/path-utils";

declare const ObjC: any;
declare const $: any;
declare function Application(name: string): any;
declare function Path(filePath: string): any;

function ns(value: string): any {
  return $.NSString.stringWithString(String(value));
}

function resolveRegularPingFangFont(fontSize: number): any {
  try {
    const pf = $.NSFont.fontWithNameSize(ns("PingFangSC-Regular"), fontSize);
    if (pf && !pf.isNil()) {
      return pf;
    }
  } catch {
    // Fallback below if PingFangSC-Regular is unavailable.
  }
  try {
    const regularWeight =
      typeof $.NSFontWeightRegular === "number" ? $.NSFontWeightRegular : 0.0;
    return $.NSFont.systemFontOfSizeWeight(fontSize, regularWeight);
  } catch {
    return $.NSFont.systemFontOfSize(fontSize);
  }
}

function buildAttributedSubtitle(text: string, fontSize: number, useDarkText: boolean): any {
  const attrs = $.NSMutableDictionary.dictionary;
  attrs.setObjectForKey(resolveRegularPingFangFont(fontSize), $.NSFontAttributeName);
  attrs.setObjectForKey(
    useDarkText ? $.NSColor.blackColor : $.NSColor.whiteColor,
    $.NSForegroundColorAttributeName
  );

  const paragraph = $.NSMutableParagraphStyle.alloc.init;
  paragraph.setAlignment($.NSTextAlignmentCenter);
  paragraph.setLineBreakMode($.NSLineBreakByWordWrapping);
  attrs.setObjectForKey(paragraph, $.NSParagraphStyleAttributeName);

  const shadow = $.NSShadow.alloc.init;
  shadow.setShadowColor(
    useDarkText
      ? $.NSColor.colorWithCalibratedWhiteAlpha(1.0, 0.35)
      : $.NSColor.colorWithCalibratedWhiteAlpha(0.0, 0.85)
  );
  shadow.setShadowBlurRadius(3.0);
  shadow.setShadowOffset($.NSMakeSize(0, -1.0));
  attrs.setObjectForKey(shadow, $.NSShadowAttributeName);

  return $.NSAttributedString.alloc.initWithStringAttributes(ns(text), attrs);
}

function isBackgroundWhiteBelowPanel(panel: any): boolean {
  try {
    const frame = panel.frame;
    if (!frame || frame.size.width < 4 || frame.size.height < 4) return false;
    const screens = $.NSScreen.screens;
    const primaryHeight =
      screens && Number(screens.count) > 0
        ? Number(screens.objectAtIndex(0).frame.size.height)
        : 900;
    const cgY = primaryHeight - (Number(frame.origin.y) + Number(frame.size.height));
    const cgRect = $.CGRectMake(
      Number(frame.origin.x),
      cgY,
      Number(frame.size.width),
      Number(frame.size.height)
    );
    const windowId = Number(panel.windowNumber);
    // kCGWindowListOptionOnScreenBelowWindow = 2; excludes the subtitle panel itself.
    const cgImage = $.CGWindowListCreateImage(cgRect, 2, windowId, 0);
    if (!cgImage) return false;
    try {
      const rep = $.NSBitmapImageRep.alloc.initWithCGImage(cgImage);
      if (!rep) return false;
      const w = Number(rep.pixelsWide);
      const h = Number(rep.pixelsHigh);
      if (w < 4 || h < 4) return false;
      const samples: Array<[number, number, number]> = [];
      const cols = 5;
      const rows = 3;
      for (let rIdx = 0; rIdx < rows; rIdx++) {
        const sy = Math.max(0, Math.min(h - 1, Math.floor(((rIdx + 0.5) * h) / rows)));
        for (let cIdx = 0; cIdx < cols; cIdx++) {
          const sx = Math.max(0, Math.min(w - 1, Math.floor(((cIdx + 0.5) * w) / cols)));
          const color = rep.colorAtXY(sx, sy);
          if (!color) continue;
          const rgb = color.colorUsingColorSpace($.NSColorSpace.sRGBColorSpace) || color;
          samples.push([
            Math.round(Number(rgb.redComponent) * 255),
            Math.round(Number(rgb.greenComponent) * 255),
            Math.round(Number(rgb.blueComponent) * 255)
          ]);
        }
      }
      return shouldUseDarkSubtitleText(samples);
    } finally {
      try {
        $.CGImageRelease(cgImage);
      } catch {
        // Ignore release error.
      }
    }
  } catch {
    return false;
  }
}

function postWakeupEvent(app: any): void {
  try {
    const eventType =
      typeof $.NSEventTypeApplicationDefined === "number"
        ? $.NSEventTypeApplicationDefined
        : 15;
    const event =
      $.NSEvent.otherEventWithTypeLocationModifierFlagsTimestampWindowNumberContextSubtypeData1Data2(
        eventType,
        $.NSMakePoint(0, 0),
        0,
        0,
        0,
        null,
        0,
        0,
        0
      );
    if (event) {
      app.postEventAtStart(event, true);
    }
  } catch {
    // Ignore wakeup event errors during shutdown.
  }
}

/**
 * macOS JXA PlayerPort using Apple Events for QuickTime Player and AppKit
 * borderless NSPanel + NSTextField driven by ObjC.registerSubclass + NSTimer.
 */
export function createCocoaPlayerPort(): PlayerPort {
  return {
    runLiveSession(request: LiveSessionRequest): LiveSessionSummary {
      if (typeof ObjC === "undefined") {
        throw new Error("JXA Objective-C bridge unavailable");
      }
      ObjC.import("Foundation");
      ObjC.import("AppKit");
      try {
        ObjC.import("CoreGraphics");
      } catch {
        // CoreGraphics background sampling is optional.
      }

      const qt = Application("QuickTime Player");
      const targetName = request.videoPath ? basenamePath(request.videoPath) : null;

      function findMatchingDocument(): any | null {
        try {
          if (!qt.running()) return null;
          const docs = qt.documents();
          if (!docs || docs.length === 0) return null;
          if (!request.videoPath) return docs[0];
          for (let i = 0; i < docs.length; i++) {
            const doc = docs[i];
            try {
              const fileObj = doc.file();
              if (fileObj && String(fileObj.toString()) === request.videoPath) {
                return doc;
              }
            } catch {
              // Some documents may not expose a file URL until loaded.
            }
            try {
              if (targetName && String(doc.name()) === targetName) {
                return doc;
              }
            } catch {
              // Continue scanning open documents.
            }
          }
          return docs[0];
        } catch {
          return null;
        }
      }

      if (request.videoPath) {
        let doc = findMatchingDocument();
        if (!doc) {
          qt.open(Path(request.videoPath));
          qt.activate();
          for (let attempt = 0; attempt < 30; attempt++) {
            doc = findMatchingDocument();
            if (doc) break;
            $.NSThread.sleepForTimeInterval(0.1);
          }
        }
        if (doc) {
          try {
            if (!Boolean(doc.playing())) {
              doc.play();
            }
          } catch {
            // Document might not allow immediate play or user paused it.
          }
        }
      }

      function pollQuickTime(): PlayerSnapshot {
        try {
          if (!qt.running()) {
            return { state: "closed", currentTime: 0, playing: false };
          }
          const doc = findMatchingDocument();
          if (!doc) {
            return { state: "idle", currentTime: 0, playing: false };
          }
          const currentTime = Number(doc.currentTime());
          const playing = Boolean(doc.playing());
          if (!Number.isFinite(currentTime)) {
            return { state: "idle", currentTime: 0, playing: false };
          }
          let docName: string | undefined;
          try {
            docName = String(doc.name());
          } catch {
            docName = undefined;
          }
          return {
            state: "active",
            currentTime,
            playing,
            ...(docName ? { documentName: docName } : {})
          };
        } catch {
          return { state: "closed", currentTime: 0, playing: false };
        }
      }

      const app = $.NSApplication.sharedApplication;
      app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);

      const mainScreen = $.NSScreen.mainScreen;
      const screenFrame = mainScreen
        ? mainScreen.visibleFrame
        : $.NSMakeRect(0, 0, 1440, 900);
      const panelWidth = Math.min(Math.round(screenFrame.size.width * 0.78), 1080);
      const padX = 24;
      const padY = 14;
      const textWidth = Math.max(200, panelWidth - padX * 2);
      const initialHeight = Math.round(request.overlay.fontSize * 2.2 + padY * 2);
      const initialX = screenFrame.origin.x + Math.round((screenFrame.size.width - panelWidth) / 2);
      const initialY = screenFrame.origin.y + Math.round(screenFrame.size.height * 0.08);

      const borderlessMask =
        typeof $.NSWindowStyleMaskBorderless === "number" ? $.NSWindowStyleMaskBorderless : 0;
      const nonActivatingMask =
        typeof $.NSWindowStyleMaskNonActivatingPanel === "number"
          ? $.NSWindowStyleMaskNonActivatingPanel
          : 1 << 7;

      const panel = $.NSPanel.alloc.initWithContentRectStyleMaskBackingDefer(
        $.NSMakeRect(initialX, initialY, panelWidth, initialHeight),
        borderlessMask | nonActivatingMask,
        $.NSBackingStoreBuffered,
        false
      );

      const floatingLevel =
        typeof $.NSFloatingWindowLevel === "number" ? $.NSFloatingWindowLevel : 3;
      const statusLevel =
        typeof $.NSStatusWindowLevel === "number" ? $.NSStatusWindowLevel : 25;
      panel.setLevel(request.overlay.windowLevel === "floating" ? floatingLevel : statusLevel);

      const joinAllSpaces =
        typeof $.NSWindowCollectionBehaviorCanJoinAllSpaces === "number"
          ? $.NSWindowCollectionBehaviorCanJoinAllSpaces
          : 1 << 0;
      const fullScreenAux =
        typeof $.NSWindowCollectionBehaviorFullScreenAuxiliary === "number"
          ? $.NSWindowCollectionBehaviorFullScreenAuxiliary
          : 1 << 8;
      panel.setCollectionBehavior(joinAllSpaces | fullScreenAux);

      const transparentBox = request.overlay.backgroundOpacity <= 0.01;
      panel.setFloatingPanel(true);
      panel.setHidesOnDeactivate(false);
      panel.setOpaque(false);
      panel.setBackgroundColor($.NSColor.clearColor);
      panel.setHasShadow(!transparentBox);
      panel.setIgnoresMouseEvents(request.overlay.clickThrough);
      panel.setMovableByWindowBackground(!request.overlay.clickThrough);
      panel.setAlphaValue(0.0);

      const box = $.NSBox.alloc.initWithFrame($.NSMakeRect(0, 0, panelWidth, initialHeight));
      box.setBoxType($.NSBoxCustom);
      box.setTitlePosition($.NSNoTitle);
      box.setBorderWidth(0);
      box.setCornerRadius(transparentBox ? 0.0 : 12.0);
      box.setFillColor(
        transparentBox
          ? $.NSColor.clearColor
          : $.NSColor.colorWithCalibratedWhiteAlpha(0.06, request.overlay.backgroundOpacity)
      );
      box.setTransparent(transparentBox);
      box.setAutoresizingMask($.NSViewWidthSizable | $.NSViewHeightSizable);

      const label = $.NSTextField.alloc.initWithFrame(
        $.NSMakeRect(padX, padY, textWidth, Math.max(24, initialHeight - padY * 2))
      );
      label.setEditable(false);
      label.setSelectable(false);
      label.setBezeled(false);
      label.setDrawsBackground(false);
      label.setAlignment($.NSTextAlignmentCenter);
      label.setMaximumNumberOfLines(0);
      label.setLineBreakMode($.NSLineBreakByWordWrapping);
      const cell = label.cell;
      if (cell) {
        cell.setWraps(true);
        cell.setScrollable(false);
        cell.setLineBreakMode($.NSLineBreakByWordWrapping);
      }
      label.setAutoresizingMask($.NSViewWidthSizable | $.NSViewHeightSizable);

      box.addSubview(label);
      panel.contentView.addSubview(box);

      let ticks = 0;
      let renders = 0;
      let lastTimeSeconds = 0;
      let stopReason = "stopped";
      let stopped = false;
      let timer: any = null;
      let currentText = "";
      let currentDarkText = false;

      function shutdown(reason: string): void {
        if (stopped) return;
        stopped = true;
        stopReason = reason;
        if (timer) {
          timer.invalidate;
          timer = null;
        }
        panel.orderOut(null);
        panel.close;
        app.stop(null);
        postWakeupEvent(app);
      }

      function renderSubtitle(text: string, visible: boolean): void {
        if (!visible || !text) {
          currentText = "";
          panel.setAlphaValue(0.0);
          return;
        }

        currentText = text;
        currentDarkText = transparentBox ? isBackgroundWhiteBelowPanel(panel) : false;
        const attrStr = buildAttributedSubtitle(text, request.overlay.fontSize, currentDarkText);
        label.setAttributedStringValue(attrStr);

        let textHeight = request.overlay.fontSize * 1.45 * Math.max(1, text.split("\n").length);
        try {
          const drawingOpts =
            ($.NSStringDrawingUsesLineFragmentOrigin || 1) |
            ($.NSStringDrawingUsesFontLeading || 2);
          const measured = attrStr.boundingRectWithSizeOptions(
            $.NSMakeSize(textWidth, 420),
            drawingOpts
          );
          if (measured && measured.size && Number.isFinite(measured.size.height)) {
            textHeight = Math.max(textHeight, Math.ceil(measured.size.height) + 6);
          }
        } catch {
          // Use estimated height fallback.
        }

        const nextHeight = Math.min(480, Math.max(36, Math.round(textHeight + padY * 2)));
        const currentFrame = panel.frame;
        panel.setFrameDisplay(
          $.NSMakeRect(currentFrame.origin.x, currentFrame.origin.y, panelWidth, nextHeight),
          true
        );
        box.setFrame($.NSMakeRect(0, 0, panelWidth, nextHeight));
        label.setFrame($.NSMakeRect(padX, padY, textWidth, Math.max(20, nextHeight - padY * 2)));
        panel.setAlphaValue(1.0);
        panel.orderFrontRegardless;
      }

      const className =
        "QTSubtitleTimerTarget_" +
        String(Date.now()) +
        "_" +
        String(Math.floor(Math.random() * 1000000));

      ObjC.registerSubclass({
        name: className,
        superclass: "NSObject",
        methods: {
          "onTick:": {
            types: ["void", ["id"]],
            implementation: function (_sender: any) {
              if (stopped) return;
              try {
                const snapshot = pollQuickTime();
                ticks++;
                if (snapshot.state === "active") {
                  lastTimeSeconds = snapshot.currentTime;
                }
                const decision = request.onTick(snapshot);
                if (decision.action === "render") {
                  renders++;
                  renderSubtitle(decision.text, decision.visible);
                } else if (decision.action === "stop") {
                  if (decision.visible && decision.text) {
                    renders++;
                    renderSubtitle(decision.text, true);
                  }
                  shutdown(decision.reason || "stopped");
                } else if (transparentBox && currentText && ticks % 3 === 0) {
                  const wantDark = isBackgroundWhiteBelowPanel(panel);
                  if (wantDark !== currentDarkText) {
                    currentDarkText = wantDark;
                    label.setAttributedStringValue(
                      buildAttributedSubtitle(currentText, request.overlay.fontSize, currentDarkText)
                    );
                  }
                }
              } catch (error) {
                shutdown("error: " + String(error));
              }
            }
          }
        }
      });

      const target = $[className].alloc.init;
      timer = $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(
        request.pollIntervalMs / 1000,
        target,
        "onTick:",
        null,
        true
      );
      $.NSRunLoop.currentRunLoop.addTimerForMode(timer, $.NSRunLoopCommonModes);

      panel.orderFrontRegardless;
      app.run;

      return {
        ticks,
        renders,
        lastTimeSeconds,
        stopReason
      };
    }
  };
}
