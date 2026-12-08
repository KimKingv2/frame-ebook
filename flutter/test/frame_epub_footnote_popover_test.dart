import 'package:flutter_test/flutter_test.dart';
import 'package:frame_ebook/reader/frame_epub_footnote.dart';
import 'package:frame_ebook/reader/frame_epub_footnote_popover.dart';
import 'package:material_ui/material_ui.dart';

TextStyle? _styleForExactText(InlineSpan span, String target) {
  if (span is! TextSpan) return null;
  if (span.toPlainText() == target) return span.style;
  for (final child in span.children ?? const <InlineSpan>[]) {
    final style = _styleForExactText(child, target);
    if (style != null) return style;
  }
  return null;
}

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
  testWidgets('renders footnote paragraphs, inline emphasis and lists',
      (tester) async {
    tester.view.physicalSize = const Size(900, 700);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    const footnote = FrameEpubFootnote(
      title: '註腳',
      content: '一般文字 粗體 斜體 第一項 第二項 引用文字',
      nodes: [
        FrameEpubFootnoteNode.element(
          tag: 'p',
          children: [
            FrameEpubFootnoteNode.text('一般文字 '),
            FrameEpubFootnoteNode.element(
              tag: 'strong',
              children: [FrameEpubFootnoteNode.text('粗體')],
            ),
            FrameEpubFootnoteNode.text(' '),
            FrameEpubFootnoteNode.element(
              tag: 'em',
              children: [FrameEpubFootnoteNode.text('斜體')],
            ),
          ],
        ),
        FrameEpubFootnoteNode.element(
          tag: 'ul',
          children: [
            FrameEpubFootnoteNode.element(
              tag: 'li',
              children: [FrameEpubFootnoteNode.text('第一項')],
            ),
            FrameEpubFootnoteNode.element(
              tag: 'li',
              children: [FrameEpubFootnoteNode.text('第二項')],
            ),
          ],
        ),
        FrameEpubFootnoteNode.element(
          tag: 'blockquote',
          children: [FrameEpubFootnoteNode.text('引用文字')],
        ),
      ],
    );

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SizedBox.expand(
            child: FrameEpubFootnotePopover(
              footnote: footnote,
              hostRect: const Rect.fromLTWH(20, 20, 860, 660),
              anchorPosition: const Offset(450, 300),
              onDismiss: () {},
            ),
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    final selectable = tester.widget<SelectableText>(find.byType(SelectableText));
    final richText = selectable.textSpan!;
    final plainText = richText.toPlainText();
    expect(plainText, contains('一般文字 粗體 斜體'));
    expect(plainText, contains('• 第一項'));
    expect(plainText, contains('• 第二項'));
    expect(plainText, contains('│ 引用文字'));
    expect(
      _styleForExactText(richText, '粗體')?.fontWeight,
      FontWeight.w700,
    );
    expect(
      _styleForExactText(richText, '斜體')?.fontStyle,
      FontStyle.italic,
    );
  });

}
