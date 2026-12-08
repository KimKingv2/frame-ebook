import 'package:flutter_test/flutter_test.dart';
import 'package:frame_ebook/reader/frame_epub_footnote.dart';
import 'package:frame_ebook/reader/frame_epub_footnote_popover.dart';
import 'package:material_ui/material_ui.dart';

void main() {
  testWidgets('positions the desktop footnote popover near its anchor',
      (tester) async {
    tester.view.physicalSize = const Size(900, 700);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    var dismissed = false;
    const host = Rect.fromLTWH(40, 40, 820, 620);
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox.expand(
            child: Stack(
              children: [
                Positioned.fill(
                  child: FrameEpubFootnotePopover(
                    footnote: const FrameEpubFootnote(
                      title: '註腳',
                      content: '這是靠近註腳標記顯示的內容。',
                    ),
                    hostRect: host,
                    anchorPosition: const Offset(840, 640),
                    onDismiss: () => dismissed = true,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('註腳'), findsOneWidget);
    expect(find.text('這是靠近註腳標記顯示的內容。'), findsOneWidget);
    expect(find.byType(Dialog), findsNothing);
    expect(find.byKey(const ValueKey('reader-footnote-overlay')), findsOneWidget);

    final surface = tester.getRect(
      find.byKey(const ValueKey('reader-footnote-popover-surface')),
    );
    expect(surface.left, greaterThanOrEqualTo(host.left));
    expect(surface.top, greaterThanOrEqualTo(host.top));
    expect(surface.right, lessThanOrEqualTo(host.right));
    expect(surface.bottom, lessThanOrEqualTo(host.bottom));
    expect(surface.width, lessThanOrEqualTo(480));
    expect(surface.top, lessThan(640));

    await tester.tap(
      find.byKey(const ValueKey('reader-footnote-close-button')),
    );
    await tester.pump();
    expect(dismissed, isTrue);
  });

  testWidgets('limits long footnotes on compact screens and supports backdrop dismissal',
      (tester) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    var dismissed = false;
    const host = Rect.fromLTWH(0, 24, 390, 780);
    final content = List.filled(60, '長篇註腳內容需要在浮層內捲動，不應遮蔽整個閱讀畫面。')
        .join('\n\n');

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox.expand(
            child: Stack(
              children: [
                Positioned.fill(
                  child: FrameEpubFootnotePopover(
                    footnote: FrameEpubFootnote(
                      title: '尾註',
                      content: content,
                    ),
                    hostRect: host,
                    anchorPosition: const Offset(195, 790),
                    onDismiss: () => dismissed = true,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    final surface = tester.getRect(
      find.byKey(const ValueKey('reader-footnote-popover-surface')),
    );
    expect(surface.width, lessThanOrEqualTo(370));
    expect(surface.height, lessThanOrEqualTo(390));
    expect(surface.left, greaterThanOrEqualTo(host.left));
    expect(surface.top, greaterThanOrEqualTo(host.top));
    expect(surface.right, lessThanOrEqualTo(host.right));
    expect(surface.bottom, lessThanOrEqualTo(host.bottom));
    expect(find.byType(SingleChildScrollView), findsOneWidget);

    await tester.tapAt(const Offset(5, 50));
    await tester.pump();
    expect(dismissed, isTrue);
  });
}
