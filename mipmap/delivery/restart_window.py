"""A local AppKit companion to the launchd updater, independent of Ultra.app."""

from pathlib import Path
import subprocess
import sys


# The pinned client ships only the wrapper and top-level delivery Python files.
_SOURCE = r"""
#import <Cocoa/Cocoa.h>

@interface LogButton : NSButton
@property(copy) NSString *logPath;
@end
@implementation LogButton
- (void)showLog:(id)sender {
    [NSWorkspace.sharedWorkspace activateFileViewerSelectingURLs:
        @[[NSURL fileURLWithPath:self.logPath]]];
}
@end

static NSTextField *label(NSView *view, NSRect frame, NSFont *font, NSColor *color) {
    NSTextField *field = [NSTextField wrappingLabelWithString:@""];
    field.frame = frame;
    field.font = font;
    field.textColor = color;
    [view addSubview:field];
    return field;
}

int main(int argc, const char **argv) {
    @autoreleasepool {
        if (argc != 4) return 1;
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
        NSPanel *panel = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 440, 168)
            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskFullSizeContentView |
                      NSWindowStyleMaskNonactivatingPanel
            backing:NSBackingStoreBuffered defer:NO];
        panel.title = @"Ultra Update";
        panel.titleVisibility = NSWindowTitleHidden;
        panel.titlebarAppearsTransparent = YES;
        panel.movableByWindowBackground = YES;
        panel.hidesOnDeactivate = NO;
        panel.floatingPanel = YES;
        panel.collectionBehavior = NSWindowCollectionBehaviorMoveToActiveSpace |
                                   NSWindowCollectionBehaviorFullScreenAuxiliary;
        NSView *view = panel.contentView;
        NSImageView *icon = [[NSImageView alloc] initWithFrame:NSMakeRect(20, 79, 68, 68)];
        icon.image = [NSWorkspace.sharedWorkspace iconForFile:@(argv[1])];
        icon.imageScaling = NSImageScaleProportionallyUpOrDown;
        [view addSubview:icon];
        NSTextField *title = label(view, NSMakeRect(102, 121, 318, 26),
            [NSFont systemFontOfSize:18 weight:NSFontWeightSemibold], NSColor.labelColor);
        title.stringValue = @(argv[2]);
        NSTextField *detail = label(view, NSMakeRect(102, 63, 316, 54),
            [NSFont systemFontOfSize:13], NSColor.secondaryLabelColor);
        detail.stringValue = @"Ultra will reopen automatically. Please leave it closed until the update finishes.";
        NSProgressIndicator *bar = [[NSProgressIndicator alloc] initWithFrame:NSMakeRect(24, 46, 392, 14)];
        bar.indeterminate = YES;
        [bar startAnimation:nil];
        [view addSubview:bar];
        NSTextField *step = label(view, NSMakeRect(23, 17, 394, 21),
            [NSFont systemFontOfSize:12], NSColor.secondaryLabelColor);
        NSString *logPath = @(argv[3]);
        [panel center];
        dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
            char line[1024];
            while (fgets(line, sizeof(line), stdin)) {
                NSString *message = [@(line) stringByTrimmingCharactersInSet:
                    NSCharacterSet.newlineCharacterSet];
                BOOL failed = [message hasPrefix:@"!"];
                dispatch_async(dispatch_get_main_queue(), ^{
                    if (failed) {
                        [bar stopAnimation:nil];
                        bar.hidden = step.hidden = YES;
                        title.stringValue = @"Ultra needs attention";
                        detail.stringValue = [message substringFromIndex:1];
                        LogButton *log = [[LogButton alloc] initWithFrame:NSMakeRect(212, 16, 110, 32)];
                        log.title = @"Show Log";
                        log.bezelStyle = NSBezelStyleRounded;
                        log.logPath = logPath;
                        log.target = log;
                        log.action = @selector(showLog:);
                        [view addSubview:log];
                        NSButton *close = [NSButton buttonWithTitle:@"Close" target:NSApp
                            action:@selector(terminate:)];
                        close.frame = NSMakeRect(324, 16, 96, 32);
                        [view addSubview:close];
                    } else {
                        step.stringValue = message;
                    }
                    if (!panel.visible) [panel orderFrontRegardless];
                });
                if (failed) return;
            }
            dispatch_async(dispatch_get_main_queue(), ^{ [NSApp terminate:nil]; });
        });
        [NSApp run];
    }
    return 0;
}
"""

_NAME = "Ultra Update"


def prepare(runner: Path) -> None:
    """Compile before quit, using the Apple developer tools required by the local build."""
    subprocess.run(
        [
            "/usr/bin/clang", "-fobjc-arc", "-framework", "Cocoa",
            "-x", "objective-c", "-", "-o", str(runner / _NAME),
        ],
        cwd=runner,
        input=_SOURCE,
        text=True,
        check=True,
        timeout=30,
    )


class RestartWindow:
    def __init__(self):
        self.process = None
        self.failed = False

    def start(self, runner: Path, app: Path, action: str):
        title = "Updating Ultra" if action == "install" else "Restoring Ultra"
        try:
            self.process = subprocess.Popen(
                [str(runner / _NAME), str(app), title, str(runner.parent / "on-quit.log")],
                cwd=runner,
                stdin=subprocess.PIPE,
                text=True,
                encoding="utf-8",
            )
        except OSError as exc:
            print(f"Could not show Ultra progress: {exc}", file=sys.stderr, flush=True)

    def update(self, message: str):
        if self.process is None or self.process.poll() is not None:
            return
        try:
            print(message, file=self.process.stdin, flush=True)
        except OSError as exc:
            print(f"Ultra progress disconnected: {exc}", file=sys.stderr, flush=True)

    def error(self, message: str):
        self.failed = True
        self.update("!" + message)

    def close(self):
        if self.process is None:
            return
        try:
            self.process.stdin.close()
        except OSError as exc:
            print(f"Ultra progress pipe closed: {exc}", file=sys.stderr, flush=True)
        # launchd cleans up the process group when the runner exits. Give errors
        # time to be read, without keeping the update job locked indefinitely.
        try:
            self.process.wait(timeout=90 if self.failed else 2)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
