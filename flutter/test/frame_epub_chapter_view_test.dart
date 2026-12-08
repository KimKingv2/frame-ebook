import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';


import 'package:flutter/gestures.dart' show GestureRecognizer;
import 'package:flutter/semantics.dart' show SemanticsAction;
import 'package:flutter/services.dart' show SystemChannels;
import 'package:flutter_svg/svg.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:frame_ebook/library/frame_book.dart';
import 'package:frame_ebook/library/frame_reader_repository.dart';
import 'package:frame_ebook/reader/frame_epub_chapter_view.dart';
import 'package:frame_ebook/reader/frame_epub_cfi.dart';
import 'package:frame_ebook/reader/frame_epub_footnote.dart';
import 'package:frame_ebook/reader/frame_epub_mathml.dart';
import 'package:frame_ebook/reader/frame_epub_table_grid.dart';
import 'package:frame_ebook/reader/frame_epub_parser.dart';
import 'package:frame_ebook/reader/frame_epub_resource_loader.dart';
import 'package:frame_ebook/reader/frame_epub_ruby_annotation.dart';
import 'package:frame_ebook/reader/frame_epub_text_paginator.dart';
import 'package:frame_ebook/reader/frame_zip_archive.dart';
import 'package:frame_ebook/transport/frame_file_source.dart';
import 'package:material_ui/material_ui.dart';
import 'package:xml/xml.dart';

class _ZipItem {
  const _ZipItem(this.name, this.bytes);
  final String name;
  final List<int> bytes;
}

class _MemoryFileSource implements FrameFileSource {
  _MemoryFileSource(this.bytes);
  final Uint8List bytes;

  @override
  Future<FrameFileResponse> open(FrameFileRequest request) async {
    final range = request.range;
    if (range == null) throw StateError('An explicit ZIP Range is required.');
    final start = range.suffixLength == null
        ? range.start!
        : bytes.length - range.suffixLength!;
    final requestedEnd = range.end ?? bytes.length - 1;
    final end = requestedEnd < bytes.length ? requestedEnd : bytes.length - 1;
    final body = Uint8List.sublistView(bytes, start, end + 1);
    return FrameFileResponse(
      statusCode: 206,
      headers: {
        'content-type': 'application/epub+zip',
        'content-length': body.length.toString(),
        'content-range': 'bytes $start-$end/' + bytes.length.toString(),
        'accept-ranges': 'bytes',
      },
      stream: Stream<List<int>>.value(body),
      onClose: () {},
      requestedRange: range,
    );
  }
}

class _GatedMemoryFileSource extends _MemoryFileSource {
  _GatedMemoryFileSource(Uint8List bytes) : super(bytes);

  bool _holdNextRequest = false;
  Completer<void>? _blocked;
  Completer<void>? _release;

  bool get isRequestBlocked => _blocked?.isCompleted ?? false;

  void holdNextRequest() {
    _blocked = Completer<void>();
    _release = Completer<void>();
    _holdNextRequest = true;
  }

  void releaseBlockedRequest() {
    final release = _release;
    if (release != null && !release.isCompleted) release.complete();
  }

  @override
  Future<FrameFileResponse> open(FrameFileRequest request) async {
    if (_holdNextRequest) {
      _holdNextRequest = false;
      _blocked!.complete();
      await _release!.future;
    }
    return super.open(request);
  }
}

Uint8List _fixture({
  String additionalIntroText = '',
  String additionalTableMarkup = '',
  String additionalSvgMarkup = '',
  String additionalParagraphMarkup = '',
  String additionalHeadMarkup = '',
  String additionalStylesheetContent = '',
  bool includeExternalSvg = false,
  bool fixedLayout = false,
  String fixedLayoutImageStyle = 'width:100%;height:100%',
  String fixedLayoutAdditionalMarkup = '',
  bool includeInlineImage = false,
  bool includeSecondaryInlineImage = false,
  bool includeCorruptInlineImage = false,
  bool includeBackgroundImage = false,
}) {
  const container = '''
<container><rootfiles>
  <rootfile full-path="OPS/book.opf"
    media-type="application/oebps-package+xml"/>
</rootfiles></container>
''';
  final layoutMeta = fixedLayout
      ? '<meta property="rendition:layout">pre-paginated</meta>'
      : '';
  final imageManifest = [
    if (fixedLayout)
      '<item id="page-image" href="Images/page.png" media-type="image/png"/>',
    if (includeInlineImage)
      '<item id="inline-image" href="Images/tall.png" media-type="image/png"/>',
    if (includeSecondaryInlineImage)
      '<item id="inline-image-small" href="Images/small.png" media-type="image/png"/>',
    if (includeCorruptInlineImage)
      '<item id="corrupt-inline-image" href="Images/corrupt.png" media-type="image/png"/>',
    if (includeBackgroundImage)
      '<item id="background-image" href="Images/background.png" media-type="image/png"/>',
    if (additionalStylesheetContent.isNotEmpty)
      '<item id="background-css" href="Styles/background.css" media-type="text/css"/>',
    if (includeExternalSvg)
      '<item id="diagram" href="Images/diagram.svg" media-type="image/svg+xml"/>',
  ].join();
  final package = '''
<package xmlns="http://www.idpf.org/2007/opf"
         xmlns:dc="http://purl.org/dc/elements/1.1/"
         version="3.0" unique-identifier="uid">
  <metadata>
    <dc:identifier id="uid">urn:uuid:widget-test</dc:identifier>
    <dc:title>Widget test</dc:title>
    <dc:language>zh-TW</dc:language>
    $layoutMeta
  </metadata>
  <manifest>
    <item id="chapter" href="Text/chapter.xhtml"
      media-type="application/xhtml+xml"/>
    <item id="notes" href="Text/notes.xhtml"
      media-type="application/xhtml+xml"/>
    $imageManifest
  </manifest>
  <spine><itemref idref="chapter"/></spine>
</package>
''';
  final chapterBody = fixedLayout
      ? '<img src="../Images/page.png" alt="漫畫頁" style="$fixedLayoutImageStyle"/>$fixedLayoutAdditionalMarkup'
      : '''
    <h1>閱讀畫面測試</h1>
    <p class="intro">這是一段 <strong>EPUB</strong> 文字。$additionalIntroText</p>
    $additionalTableMarkup
    $additionalSvgMarkup
    ${includeExternalSvg ? '<img src="../Images/diagram.svg" alt="外部 SVG 圖形"/>' : ''}
    $additionalParagraphMarkup
    <p><a href="chapter.xhtml#inside">章內連結</a></p>
    <p>句尾註腳 <a id="note-ref-1" epub:type="noteref" href="#footnote-1">[1]</a></p>
    <p>跨文件尾註 <a epub:type="noteref" href="notes.xhtml#endnote-2">[2]</a></p>
    <p>舊版註腳 <a class="noteref" href="#legacy-note">[3]</a></p>
    <div id="legacy-note" class="footnote"><p>這是 EPUB 2 註腳。</p></div>
    <aside id="footnote-1" epub:type="footnote">
      <p>這是註腳的內文。</p>
      <a role="doc-backlink" href="#note-ref-1">返回正文</a>
    </aside>
    <p id="inside">章節目標</p>
    ''';
  final chapter = '''
<html xmlns="http://www.w3.org/1999/xhtml"
      xmlns:epub="http://www.idpf.org/2007/ops">
  <head><title>Widget fixture</title>$additionalHeadMarkup</head>
  <body>$chapterBody</body>
</html>
''';
  const notes = '''
<html xmlns="http://www.w3.org/1999/xhtml"
      xmlns:epub="http://www.idpf.org/2007/ops">
  <body>
    <ol epub:type="endnotes">
      <li id="endnote-2" epub:type="endnote"><p>這是跨文件尾註。</p></li>
    </ol>
  </body>
</html>
''';
  return _buildZip([
    _ZipItem('mimetype', utf8.encode('application/epub+zip')),
    _ZipItem('META-INF/container.xml', utf8.encode(container)),
    _ZipItem('OPS/book.opf', utf8.encode(package)),
    _ZipItem('OPS/Text/chapter.xhtml', utf8.encode(chapter)),
    _ZipItem('OPS/Text/notes.xhtml', utf8.encode(notes)),
    if (fixedLayout)
      _ZipItem(
        'OPS/Images/page.png',
        base64Decode(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        ),
      ),
    if (includeInlineImage)
      _ZipItem(
        'OPS/Images/tall.png',
        base64Decode(
          'iVBORw0KGgoAAAANSUhEUgAAADwAAACMCAIAAACvVF1QAAAAp0lEQVR4nO3OQQ3AIAAAMUDnNCEORfOwx5ElrYLOZ5/xN+t24AvpinRFuiJdka5IV6Qr0hXpinRFuiJdka5IV6Qr0hXpinRFuiJdka5IV6Qr0hXpinRFuiJdka5IV6Qr0hXpinRFuiJdka5IV6Qr0hXpinRFuiJdka5IV6Qr0hXpinRFuiJdka5IV6Qr0hXpinRFuiJdka5IV6Qr0hXpinRFuiJdka68OywC1I9PrzMAAAAASUVORK5CYII=',
        ),
      ),
    if (includeSecondaryInlineImage)
      _ZipItem(
        'OPS/Images/small.png',
        base64Decode(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        ),
      ),
    if (includeCorruptInlineImage)
      _ZipItem(
        'OPS/Images/corrupt.png',
        utf8.encode('This file is deliberately not a PNG image.'),
      ),
    if (includeBackgroundImage)
      _ZipItem(
        'OPS/Images/background.png',
        base64Decode(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        ),
      ),
    if (additionalStylesheetContent.isNotEmpty)
      _ZipItem(
        'OPS/Styles/background.css',
        utf8.encode(additionalStylesheetContent),
      ),
    if (includeExternalSvg)
      _ZipItem(
        'OPS/Images/diagram.svg',
        utf8.encode(
          '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="48" viewBox="0 0 96 48"><rect width="96" height="48" rx="6" fill="#7654B9"/><circle cx="48" cy="24" r="12" fill="#FFFFFF"/></svg>',
        ),
      ),
  ]);
}

Uint8List _buildZip(List<_ZipItem> items) {
  final output = <int>[];
  final central = <int>[];
  for (final item in items) {
    final name = utf8.encode(item.name);
    final bytes = Uint8List.fromList(item.bytes);
    final crc = _crc32(bytes);
    final offset = output.length;

    _write32(output, 0x04034b50);
    _write16(output, 20);
    _write16(output, 0x0800);
    _write16(output, 0);
    _write16(output, 0);
    _write16(output, 0);
    _write32(output, crc);
    _write32(output, bytes.length);
    _write32(output, bytes.length);
    _write16(output, name.length);
    _write16(output, 0);
    output
      ..addAll(name)
      ..addAll(bytes);

    _write32(central, 0x02014b50);
    _write16(central, 0x0314);
    _write16(central, 20);
    _write16(central, 0x0800);
    _write16(central, 0);
    _write16(central, 0);
    _write16(central, 0);
    _write32(central, crc);
    _write32(central, bytes.length);
    _write32(central, bytes.length);
    _write16(central, name.length);
    _write16(central, 0);
    _write16(central, 0);
    _write16(central, 0);
    _write16(central, 0);
    _write32(central, 0);
    _write32(central, offset);
    central.addAll(name);
  }
  final centralOffset = output.length;
  output.addAll(central);
  _write32(output, 0x06054b50);
  _write16(output, 0);
  _write16(output, 0);
  _write16(output, items.length);
  _write16(output, items.length);
  _write32(output, central.length);
  _write32(output, centralOffset);
  _write16(output, 0);
  return Uint8List.fromList(output);
}

int _crc32(List<int> bytes) {
  var crc = 0xffffffff;
  for (final byte in bytes) {
    crc ^= byte;
    for (var bit = 0; bit < 8; bit++) {
      crc = (crc & 1) == 1 ? (crc >> 1) ^ 0xedb88320 : crc >> 1;
    }
  }
  return (crc ^ 0xffffffff) & 0xffffffff;
}

void _write16(List<int> output, int value) {
  output
    ..add(value & 0xff)
    ..add((value >> 8) & 0xff);
}

void _write32(List<int> output, int value) {
  output
    ..add(value & 0xff)
    ..add((value >> 8) & 0xff)
    ..add((value >> 16) & 0xff)
    ..add((value >> 24) & 0xff);
}

Future<void> _tapInlineLink(
  WidgetTester tester, {
  required String paragraphContains,
  required String linkText,
}) async {
  final selectableFinder = find.byWidgetPredicate(
    (candidate) =>
        candidate is SelectableText &&
        (candidate.textSpan?.toPlainText().contains(paragraphContains) ??
            false),
  );
  expect(selectableFinder, findsOneWidget);
  final selectable = tester.widget<SelectableText>(selectableFinder);
  final displayedText = selectable.textSpan!.toPlainText();
  final linkOffset = displayedText.indexOf(linkText);
  expect(linkOffset, greaterThanOrEqualTo(0));
  final editableFinder = find.descendant(
    of: selectableFinder,
    matching: find.byType(EditableText),
  );
  final editable = tester.state<EditableTextState>(editableFinder);
  final caret = editable.renderEditable.getLocalRectForCaret(
    TextPosition(offset: linkOffset + linkText.length ~/ 2),
  );
  await tester.tapAt(editable.renderEditable.localToGlobal(caret.center));
}

void main() {
  test('computes UTF-16 grapheme boundaries for combining and emoji clusters', () {
    const sample = 'e\u0301|👩‍👩‍👧‍👦|🇹🇼|1️⃣|👍🏽';
    expect(
      FrameEpubGraphemeBreaks.endOffsets(sample),
      {2, 3, 14, 15, 19, 20, 23, 24, 28},
    );
  });

  test('maps a cross-inline selection to its original XHTML text nodes', () {
    final first = XmlText('Hello ');
    final second = XmlText('bold world');
    final selection = FrameEpubTextSelectionMapper.map(
      selection: const TextSelection(baseOffset: 2, extentOffset: 12),
      displayedText: 'Hello bold world',
      sources: [
        FrameEpubTextRangeSource(
          start: 0,
          end: 6,
          node: first,
          sourceOffsets: [0, 1, 2, 3, 4, 5, 6],
        ),
        FrameEpubTextRangeSource(
          start: 6,
          end: 16,
          node: second,
          sourceOffsets: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        ),
      ],
    );

    expect(selection, isNotNull);
    expect(selection!.quote, 'llo bold w');
    expect(identical(selection.startNode, first), isTrue);
    expect(selection.startOffset, 2);
    expect(identical(selection.endNode, second), isTrue);
    expect(selection.endOffset, 6);
  });

  test('omits synthetic wrap hints while preserving source zero-width spaces',
      () {
    final source = XmlText('a\u200Bb');
    final selection = FrameEpubTextSelectionMapper.map(
      selection: const TextSelection(baseOffset: 0, extentOffset: 4),
      displayedText: 'a\u200B\u200Bb',
      sources: [
        FrameEpubTextRangeSource(
          start: 0,
          end: 4,
          node: source,
          sourceOffsets: [0, 1, 2, 2, 3],
        ),
      ],
    );

    expect(selection, isNotNull);
    expect(selection!.quote, 'a\u200Bb');
    expect(selection.startOffset, 0);
    expect(selection.endOffset, 3);
  });

  test('copies selected text without synthetic hints but keeps authored U+200B',
      () {
    final source = XmlText('a\u200Bb');
    final copied = FrameEpubTextSelectionMapper.textForClipboard(
      displayedText: 'a\u200B\u200Bb',
      selection: const TextSelection(baseOffset: 0, extentOffset: 4),
      sources: [
        FrameEpubTextRangeSource(
          start: 0,
          end: 4,
          node: source,
          sourceOffsets: [0, 1, 2, 2, 3],
        ),
      ],
    );

    expect(copied, 'a\u200Bb');
  });

  test('copies a selection across inline nodes without losing CFI boundaries', () {
    final firstNode = XmlText('ab');
    final secondNode = XmlText('cd');
    const displayedText = 'ab\u200Bcd\u200B';
    const selection = TextSelection(baseOffset: 0, extentOffset: 6);
    final sources = [
      FrameEpubTextRangeSource(
        start: 0,
        end: 3,
        node: firstNode,
        sourceOffsets: [0, 1, 2, 2],
      ),
      FrameEpubTextRangeSource(
        start: 3,
        end: 6,
        node: secondNode,
        sourceOffsets: [0, 1, 2, 2],
      ),
    ];

    expect(
      FrameEpubTextSelectionMapper.textForClipboard(
        displayedText: displayedText,
        selection: selection,
        sources: sources,
      ),
      'abcd',
    );

    final mapped = FrameEpubTextSelectionMapper.map(
      selection: selection,
      displayedText: displayedText,
      sources: sources,
    );
    expect(mapped, isNotNull);
    expect(mapped!.startNode, same(firstNode));
    expect(mapped.startOffset, 0);
    expect(mapped.endNode, same(secondNode));
    expect(mapped.endOffset, 2);
    expect(mapped.quote, 'abcd');
  });

  test('maps UTF-16 selection offsets around supplementary Unicode characters', () {
    final source = XmlText('a😀b');
    final selection = FrameEpubTextSelectionMapper.map(
      selection: const TextSelection(baseOffset: 1, extentOffset: 3),
      displayedText: 'a😀b',
      sources: [
        FrameEpubTextRangeSource(
          start: 0,
          end: 4,
          node: source,
          sourceOffsets: [0, 1, 1, 3, 4],
        ),
      ],
    );

    expect(selection, isNotNull);
    expect(selection!.quote, '😀');
    expect(selection.startOffset, 1);
    expect(selection.endOffset, 3);
  });

  test('maps selection offsets after a first-line layout placeholder', () {
    final source = XmlText('首行縮排');
    final selection = FrameEpubTextSelectionMapper.map(
      selection: const TextSelection(baseOffset: 1, extentOffset: 5),
      displayedText: '\uFFFC首行縮排',
      sources: [
        FrameEpubTextRangeSource(
          start: 1,
          end: 5,
          node: source,
          sourceOffsets: [0, 1, 2, 3, 4],
        ),
      ],
    );

    expect(selection, isNotNull);
    expect(selection!.quote, '首行縮排');
    expect(selection.startOffset, 0);
    expect(selection.endOffset, 4);
  });

  test('rejects collapsed or text-free placeholder-only selections', () {
    final source = XmlText('visible');
    expect(
      FrameEpubTextSelectionMapper.map(
        selection: const TextSelection.collapsed(offset: 2),
        displayedText: 'visible',
        sources: [
          FrameEpubTextRangeSource(
            start: 0,
            end: 7,
            node: source,
            sourceOffsets: [0, 1, 2, 3, 4, 5, 6, 7],
          ),
        ],
      ),
      isNull,
    );
    expect(
      FrameEpubTextSelectionMapper.map(
        selection: const TextSelection(baseOffset: 0, extentOffset: 1),
        displayedText: '\uFFFC',
        sources: const [],
      ),
      isNull,
    );
  });

  testWidgets(
      'wraps long URLs and words while keeping them selectable in EPUB text',
      (tester) async {
    const markup = '''
      <p style="overflow-wrap:anywhere">
        URL：https://example.com/verylongpathwithoutanyspaces0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789
      </p>
      <p style="word-break:break-all">
        ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ
      </p>
      <p style="overflow-wrap:break-word">
        nested-token-ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789
      </p>
    ''';
    final bytes = _fixture(additionalParagraphMarkup: markup);
    final book = FrameBook.fromJson({
      'id': 'chapter-long-token-wrapping-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/long-token-wrapping.epub',
      'fileName': 'long-token-wrapping.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(360, 640);
      tester.view.devicePixelRatio = 1;
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 300,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final selectableParagraphs = tester
          .widgetList<SelectableText>(find.byType(SelectableText))
          .toList(growable: false);
      final tokenParagraphs = selectableParagraphs
          .where(
            (item) => item.textSpan?.toPlainText().contains('\u200B') ?? false,
          )
          .toList(growable: false);
      expect(tokenParagraphs, hasLength(3));

      final renderedUrl = tokenParagraphs[0].textSpan!.toPlainText();
      expect(
        renderedUrl.replaceAll('\u200B', ''),
        contains('https://example.com/verylongpathwithoutanyspaces'),
      );
      expect(renderedUrl.split('\u200B').length, greaterThan(20));
      expect(
        tester.getSize(find.byWidget(tokenParagraphs[0])).height,
        greaterThan(32),
        reason: 'A long URL should occupy wrapped lines in the regular paragraph.',
      );

      final renderedWord = tokenParagraphs[1].textSpan!.toPlainText();
      expect(
        renderedWord.replaceAll('\u200B', ''),
        contains('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'),
      );
      final renderedNested = tokenParagraphs[2].textSpan!.toPlainText();
      expect(
        renderedNested.replaceAll('\u200B', ''),
        contains('nested-token-ABCDEFGHIJKLMNOPQRSTUVWXYZ'),
      );

      expect(tokenParagraphs[0].contextMenuBuilder, isNotNull);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      await archive.close();
    }
  });

  testWidgets(
      'keyboard copy strips layout hints and cut never mutates EPUB text',
      (tester) async {
    const sourceText =
        'CopyProbe: ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    final bytes = _fixture(additionalIntroText: sourceText);
    final book = FrameBook.fromJson({
      'id': 'chapter-clean-copy-intent-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/clean-copy-intent.epub',
      'fileName': 'clean-copy-intent.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final clipboardWrites = <String>[];
    final messenger = tester.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(
      SystemChannels.platform,
      (call) async {
        if (call.method == 'Clipboard.setData') {
          final arguments = call.arguments as Map<Object?, Object?>;
          clipboardWrites.add(arguments['text'] as String);
        }
        return null;
      },
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);
      FrameEpubTextSelection? mappedSelection;

      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 300,
            onTextSelection: (selection) {
              mappedSelection = selection;
            },
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final renderedSelectableTexts = tester
          .widgetList<SelectableText>(find.byType(SelectableText))
          .map((item) => item.textSpan?.toPlainText() ?? '')
          .toList(growable: false);
      expect(
        renderedSelectableTexts
            .where((value) => value.contains('CopyProbe:'))
            .length,
        1,
        reason: 'Rendered selectable text: $renderedSelectableTexts',
      );
      final selectableFinder = find.byWidgetPredicate(
        (candidate) =>
            candidate is SelectableText &&
            (candidate.textSpan?.toPlainText().contains('CopyProbe:') ?? false),
      );
      expect(selectableFinder, findsOneWidget);
      final selectable = tester.widget<SelectableText>(selectableFinder);
      final displayedText = selectable.textSpan!.toPlainText();
      expect(displayedText, contains(sourceText));
      final editableFinder = find.descendant(
        of: selectableFinder,
        matching: find.byType(EditableText),
      );
      final editable = tester.state<EditableTextState>(editableFinder);
      final copyStart = displayedText.indexOf('CopyProbe:');
      expect(copyStart, greaterThanOrEqualTo(0));
      final selection = TextSelection(
        baseOffset: copyStart,
        extentOffset: displayedText.length,
      );

      editable.userUpdateTextEditingValue(
        TextEditingValue(text: displayedText, selection: selection),
        SelectionChangedCause.longPress,
      );
      await tester.pump();

      expect(editable.textEditingValue.selection, selection);
      expect(mappedSelection, isNotNull);
      expect(mappedSelection!.quote, sourceText);
      const sourcePrefix = ' 文字。';
      expect(mappedSelection!.startOffset, sourcePrefix.length);
      expect(
        mappedSelection!.endOffset,
        sourcePrefix.length + sourceText.length,
      );
      final annotationSelection = mappedSelection;

      Actions.invoke(
        tester.element(selectableFinder),
        CopySelectionTextIntent.copy,
      );
      await tester.pump();

      expect(clipboardWrites, [sourceText]);
      expect(editable.textEditingValue.text, displayedText);
      expect(editable.textEditingValue.selection, selection);
      expect(mappedSelection, same(annotationSelection));

      final contextMenu = selectable.contextMenuBuilder!(
        tester.element(selectableFinder),
        editable,
      );
      expect(contextMenu, isA<AdaptiveTextSelectionToolbar>());
      final toolbar = contextMenu as AdaptiveTextSelectionToolbar;
      final copyItem = toolbar.buttonItems!.singleWhere(
        (item) => item.type == ContextMenuButtonType.copy,
      );
      expect(copyItem.onPressed, isNotNull);
      copyItem.onPressed!.call();
      await tester.pump();

      expect(clipboardWrites, [sourceText, sourceText]);
      expect(editable.textEditingValue.text, displayedText);
      expect(editable.textEditingValue.selection, selection);
      expect(mappedSelection, same(annotationSelection));

      Actions.invoke(
        tester.element(selectableFinder),
        CopySelectionTextIntent.cut(SelectionChangedCause.keyboard),
      );
      await tester.pump();

      expect(clipboardWrites, [sourceText, sourceText]);
      expect(editable.textEditingValue.text, displayedText);
      expect(editable.textEditingValue.selection, selection);
      expect(mappedSelection, same(annotationSelection));
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      messenger.setMockMethodCallHandler(SystemChannels.platform, null);
      await archive.close();
    }
  });

  testWidgets(
      'keeps inline EPUB links selectable and copyable with surrounding text',
      (tester) async {
    const paragraph = '連結前文字 <a href="chapter.xhtml#inside">連結文字</a> 連結後文字';
    final bytes = _fixture(
      additionalParagraphMarkup: '<p>$paragraph</p>',
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-inline-link-selection-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/inline-link-selection.epub',
      'fileName': 'inline-link-selection.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final clipboardWrites = <String>[];
    final messenger = tester.binding.defaultBinaryMessenger;
    final semanticsHandle = tester.ensureSemantics();
    messenger.setMockMethodCallHandler(
      SystemChannels.platform,
      (call) async {
        if (call.method == 'Clipboard.setData') {
          final arguments = call.arguments as Map<Object?, Object?>;
          clipboardWrites.add(arguments['text'] as String);
        }
        return null;
      },
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);
      FrameEpubTextSelection? mappedSelection;
      String? followedHref;

      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 300,
            onTextSelection: (selection) {
              mappedSelection = selection;
            },
            onInternalLink: (href) => followedHref = href,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final selectableFinder = find.byWidgetPredicate(
        (candidate) =>
            candidate is SelectableText &&
            (candidate.textSpan?.toPlainText().contains('連結前文字') ?? false) &&
            (candidate.textSpan?.toPlainText().contains('連結後文字') ?? false),
      );
      expect(selectableFinder, findsOneWidget);
      final selectable = tester.widget<SelectableText>(selectableFinder);
      final displayedText = selectable.textSpan!.toPlainText();
      expect(
        displayedText.replaceAll('\uFFFC', ''),
        '連結前文字 連結文字 連結後文字',
      );

      final linkSpans = <TextSpan>[];
      void collectLinkSpans(InlineSpan span) {
        if (span is! TextSpan) return;
        if (span.recognizer != null) linkSpans.add(span);
        for (final child in span.children ?? const <InlineSpan>[]) {
          collectLinkSpans(child);
        }
      }

      collectLinkSpans(selectable.textSpan!);
      expect(linkSpans, isNotEmpty);
      final linkPlaceholders = <WidgetSpan>[];
      void collectLinkPlaceholders(InlineSpan span) {
        if (span is TextSpan) {
          for (final child in span.children ?? const <InlineSpan>[]) {
            collectLinkPlaceholders(child);
          }
        } else if (span is WidgetSpan) {
          linkPlaceholders.add(span);
        }
      }

      collectLinkPlaceholders(selectable.textSpan!);
      expect(linkPlaceholders, hasLength(1));
      expect(
        linkPlaceholders.single.child,
        isA<FrameEpubLinkSemanticsPlaceholder>(),
      );
      final semanticLink =
          linkPlaceholders.single.child as FrameEpubLinkSemanticsPlaceholder;
      expect(semanticLink.label, '連結文字');
      final semanticsData = tester
          .getSemantics(find.bySemanticsLabel('連結文字'))
          .getSemanticsData();
      expect(semanticsData.flagsCollection.isLink, isTrue);
      expect(semanticsData.hasAction(SemanticsAction.tap), isTrue);

      final editableFinder = find.descendant(
        of: selectableFinder,
        matching: find.byType(EditableText),
      );
      final editable = tester.state<EditableTextState>(editableFinder);
      final selection = TextSelection(
        baseOffset: 0,
        extentOffset: displayedText.length,
      );
      editable.userUpdateTextEditingValue(
        TextEditingValue(text: displayedText, selection: selection),
        SelectionChangedCause.longPress,
      );
      await tester.pump();

      expect(editable.textEditingValue.selection, selection);
      expect(mappedSelection, isNotNull);
      expect(mappedSelection!.quote, '連結前文字 連結文字 連結後文字');
      expect(mappedSelection!.startNode.value, '連結前文字 ');
      expect(mappedSelection!.endNode.value, ' 連結後文字');

      Actions.invoke(
        tester.element(selectableFinder),
        CopySelectionTextIntent.copy,
      );
      await tester.pump();
      expect(clipboardWrites, ['連結前文字 連結文字 連結後文字']);

      await _tapInlineLink(
        tester,
        paragraphContains: '連結前文字',
        linkText: '連結文字',
      );
      await tester.pumpAndSettle();
      expect(followedHref, 'chapter.xhtml#inside');
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      semanticsHandle.dispose();
      messenger.setMockMethodCallHandler(SystemChannels.platform, null);
      await archive.close();
    }
  });

  testWidgets(
      'paginates long inline links and preserves later-fragment selection',
      (tester) async {
    const linkPhrase = '可跨頁連結文字';
    final linkText = List.filled(64, linkPhrase).join('、');
    const prefix = '連結之前的段落文字。';
    const suffix = '連結之後的段落文字。';
    final bytes = _fixture(
      additionalParagraphMarkup:
          '<p>$prefix<a href="chapter.xhtml#inside">$linkText</a>$suffix</p>',
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-paginated-inline-link-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/paginated-inline-link.epub',
      'fileName': 'paginated-inline-link.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final pageController = PageController();
    final clipboardWrites = <String>[];
    final messenger = tester.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(
      SystemChannels.platform,
      (call) async {
        if (call.method == 'Clipboard.setData') {
          final arguments = call.arguments as Map<Object?, Object?>;
          clipboardWrites.add(arguments['text'] as String);
        }
        return null;
      },
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);
      final linkedNode = chapter.document.descendants
          .whereType<XmlText>()
          .firstWhere((node) => node.value == linkText);
      FrameEpubTextSelection? mappedSelection;
      String? followedHref;

      tester.view.physicalSize = const Size(320, 220);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            paginated: true,
            pageController: pageController,
            onTextSelection: (selection) {
              mappedSelection = selection;
            },
            onInternalLink: (href) => followedHref = href,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      expect(pageController.hasClients, isTrue);
      expect(pageController.position.maxScrollExtent, greaterThan(0));
      final pageCount =
          (pageController.position.maxScrollExtent /
                  pageController.position.viewportDimension)
              .round() +
              1;

      bool containsWidgetSpan(InlineSpan span) {
        if (span is! TextSpan) return span is WidgetSpan;
        return (span.children ?? const <InlineSpan>[])
            .any(containsWidgetSpan);
      }

      Finder? laterFragmentFinder;
      EditableTextState? laterEditable;
      int? laterLocalLinkOffset;

      for (var page = 1; page < pageCount; page++) {
        pageController.jumpToPage(page);
        await tester.pumpAndSettle();
        final candidates = tester
            .widgetList<SelectableText>(find.byType(SelectableText))
            .where((widget) =>
                (widget.textSpan?.toPlainText().contains(linkPhrase) ?? false) &&
                !containsWidgetSpan(widget.textSpan!))
            .toList(growable: false);

        for (final candidate in candidates) {
          final recognizers = <GestureRecognizer>[];
          void collectRecognizers(InlineSpan span) {
            if (span is TextSpan && span.recognizer != null) {
              recognizers.add(span.recognizer!);
            }
            if (span is TextSpan) {
              for (final child in span.children ?? const <InlineSpan>[]) {
                collectRecognizers(child);
              }
            }
          }

          collectRecognizers(candidate.textSpan!);
          if (recognizers.isEmpty) continue;

          final candidateFinder = find.byWidget(candidate);
          final candidateText = candidate.textSpan!.toPlainText();
          final linkOffset = candidateText.indexOf(linkPhrase);
          if (linkOffset < 0) continue;
          final candidateEditableFinder = find.descendant(
            of: candidateFinder,
            matching: find.byType(EditableText),
          );
          final candidateEditable =
              tester.state<EditableTextState>(candidateEditableFinder);
          final candidateSelection = TextSelection(
            baseOffset: linkOffset,
            extentOffset: linkOffset + linkPhrase.length,
          );
          mappedSelection = null;
          candidateEditable.userUpdateTextEditingValue(
            TextEditingValue(
              text: candidateText,
              selection: candidateSelection,
            ),
            SelectionChangedCause.longPress,
          );
          await tester.pump();

          final mapped = mappedSelection;
          if (mapped == null ||
              !identical(mapped.startNode, linkedNode) ||
              !identical(mapped.endNode, linkedNode) ||
              mapped.startOffset <= 0) {
            continue;
          }

          laterFragmentFinder = candidateFinder;
          laterEditable = candidateEditable;
          laterLocalLinkOffset = linkOffset;
          break;
        }
        if (laterFragmentFinder != null) break;
      }

      expect(
        laterFragmentFinder,
        isNotNull,
        reason: 'A later page must retain a clickable fragment whose CFI '
            'offset is inside the original link text.',
      );
      final selectableFinder = laterFragmentFinder!;
      final editable = laterEditable!;
      final localLinkOffset = laterLocalLinkOffset!;

      expect(mappedSelection, isNotNull);
      expect(identical(mappedSelection!.startNode, linkedNode), isTrue);
      expect(identical(mappedSelection!.endNode, linkedNode), isTrue);
      expect(mappedSelection!.startOffset, greaterThan(0));
      expect(
        mappedSelection!.endOffset,
        greaterThan(mappedSelection!.startOffset),
      );
      expect(mappedSelection!.quote, linkPhrase);

      Actions.invoke(
        tester.element(selectableFinder),
        CopySelectionTextIntent.copy,
      );
      await tester.pump();
      expect(clipboardWrites, [linkPhrase]);

      final caret = editable.renderEditable.getLocalRectForCaret(
        TextPosition(offset: localLinkOffset + linkPhrase.length ~/ 2),
      );
      await tester.tapAt(
        editable.renderEditable.localToGlobal(caret.center),
      );
      await tester.pumpAndSettle();
      expect(followedHref, 'chapter.xhtml#inside');
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      messenger.setMockMethodCallHandler(SystemChannels.platform, null);
      pageController.dispose();
      await archive.close();
    }
  });

  testWidgets('renders XHTML text and forwards internal links', (tester) async {
    final bytes = _fixture(
      additionalParagraphMarkup:
          '<p style="text-indent: 2em">首行縮排回歸</p>',
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-widget-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/widget.epub',
      'fileName': 'widget.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);
      final selectedNode = chapter.document.descendants
          .whereType<XmlText>()
          .firstWhere((node) => node.value == 'EPUB');
      final annotationCfi = FrameEpubCfi.createRange(
        book: epub,
        spineIndex: 0,
        startNode: selectedNode,
        startOffset: 0,
        endNode: selectedNode,
        endOffset: selectedNode.value.length,
      )!;
      String? followedHref;
      FrameEpubFootnote? openedFootnote;
      Offset? openedFootnotePosition;

      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: SizedBox.expand(
            child: FrameEpubChapterView(
              chapter: chapter,
              resourceLoader: loader,
              annotations: [
                FrameReaderAnnotation(
                  id: 'test-yellow-highlight',
                  bookId: book.id,
                  type: 'highlight',
                  cfi: annotationCfi,
                  quote: 'EPUB',
                  color: 'yellow',
                  createdAt: 1,
                ),
                FrameReaderAnnotation(
                  id: 'test-note',
                  bookId: book.id,
                  type: 'note',
                  cfi: annotationCfi,
                  quote: 'EPUB',
                  text: '測試筆記',
                  color: 'violet',
                  createdAt: 2,
                ),
              ],
              onInternalLink: (href) => followedHref = href,
              onFootnote: (footnote, globalPosition) {
                openedFootnote = footnote;
                openedFootnotePosition = globalPosition;
              },
            ),
          ),
        ),
      ));
      await tester.pumpAndSettle();

      expect(find.text('閱讀畫面測試'), findsOneWidget);
      expect(find.textContaining('EPUB'), findsOneWidget);
      expect(find.text('章節目標'), findsOneWidget);
      expect(find.byType(SelectableText), findsWidgets);
      final indentedParagraph = tester
          .widgetList<SelectableText>(find.byType(SelectableText))
          .firstWhere(
            (widget) =>
                widget.textSpan?.toPlainText().contains('首行縮排回歸') ?? false,
          );
      final indent = (indentedParagraph.textSpan!.children!
          .whereType<WidgetSpan>()
          .single
          .child) as SizedBox;
      expect(indent.width, 32);
      expect(indent.height, 0);

      final paragraph = tester
          .widgetList<SelectableText>(find.byType(SelectableText))
          .firstWhere(
            (widget) =>
                widget.textSpan?.toPlainText().contains('EPUB') ?? false,
          );
      final paragraphSpan = paragraph.textSpan!;
      final markedSpan = <TextSpan>[];
      void collectMarkedSpans(InlineSpan span) {
        if (span is! TextSpan) return;
        if (span.style?.backgroundColor != null ||
            span.style?.decoration != null) {
          markedSpan.add(span);
        }
        for (final child in span.children ?? const <InlineSpan>[]) {
          collectMarkedSpans(child);
        }
      }
      collectMarkedSpans(paragraphSpan);
      expect(
        markedSpan.any(
          (span) =>
              span.text == 'EPUB' &&
              span.style?.backgroundColor != null &&
              span.style?.decorationStyle == TextDecorationStyle.wavy,
        ),
        isTrue,
      );

      await _tapInlineLink(
        tester,
        paragraphContains: '句尾註腳',
        linkText: '[1]',
      );
      await tester.pumpAndSettle();
      expect(openedFootnote?.title, '註腳');
      expect(openedFootnote?.content, '這是註腳的內文。');
      expect(openedFootnotePosition, isNotNull);
      expect(openedFootnotePosition!.dx.isFinite, isTrue);
      expect(openedFootnotePosition!.dy.isFinite, isTrue);
      expect(followedHref, isNull);
      expect(find.text('這是註腳的內文。'), findsNothing);

      await _tapInlineLink(
        tester,
        paragraphContains: '跨文件尾註',
        linkText: '[2]',
      );
      await tester.pumpAndSettle();
      expect(openedFootnote?.title, '尾註');
      expect(openedFootnote?.content, '這是跨文件尾註。');
      expect(followedHref, isNull);

      await _tapInlineLink(
        tester,
        paragraphContains: '舊版註腳',
        linkText: '[3]',
      );
      await tester.pumpAndSettle();
      expect(openedFootnote?.title, '註腳');
      expect(openedFootnote?.content, '這是 EPUB 2 註腳。');
      expect(followedHref, isNull);

      await _tapInlineLink(
        tester,
        paragraphContains: '章內連結',
        linkText: '章內連結',
      );
      expect(followedHref, 'chapter.xhtml#inside');
    } finally {
      await archive.close();
    }
  });
  testWidgets('renders superscript and subscript without replacing source text',
      (tester) async {
    final bytes = _fixture(
      additionalParagraphMarkup: '''
        <p>Water H<sub>2</sub>O and x<sup>3</sup>.</p>
        <p>Author style: CO<span style="font-variant-position: sub">2</span>.</p>
      ''',
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-script-position-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/script-position.epub',
      'fileName': 'script-position.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);
      final subscriptNode = chapter.document.descendants
          .whereType<XmlText>()
          .firstWhere((node) => node.value == '2');
      final subscriptCfi = FrameEpubCfi.createRange(
        book: epub,
        spineIndex: 0,
        startNode: subscriptNode,
        startOffset: 0,
        endNode: subscriptNode,
        endOffset: subscriptNode.value.length,
      )!;

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox.expand(
              child: FrameEpubChapterView(
                chapter: chapter,
                resourceLoader: loader,
                annotations: [
                  FrameReaderAnnotation(
                    id: 'subscript-source-range',
                    bookId: book.id,
                    type: 'highlight',
                    cfi: subscriptCfi,
                    quote: '2',
                    color: 'mint',
                    createdAt: 1,
                  ),
                ],
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      final selectable = tester
          .widgetList<SelectableText>(find.byType(SelectableText))
          .firstWhere(
            (widget) =>
                widget.textSpan?.toPlainText().contains('Water H2O and x3') ??
                false,
          );
      final root = selectable.textSpan!;
      final spans = <TextSpan>[];

      void collect(InlineSpan span) {
        if (span is! TextSpan) return;
        spans.add(span);
        for (final child in span.children ?? const <InlineSpan>[]) {
          collect(child);
        }
      }

      collect(root);
      final subscript = spans.firstWhere(
        (span) =>
            span.text == null &&
            span.toPlainText() == '2' &&
            span.style?.fontFeatures?.any(
                  (feature) =>
                      feature.feature == 'subs' && feature.value == 1,
                ) ==
                true,
      );
      final superscript = spans.firstWhere(
        (span) =>
            span.text == null &&
            span.toPlainText() == '3' &&
            span.style?.fontFeatures?.any(
                  (feature) =>
                      feature.feature == 'sups' && feature.value == 1,
                ) ==
                true,
      );
      final subscriptText =
          spans.firstWhere((span) => span.text == '2');
      expect(subscript.style?.fontSize, lessThan(root.style?.fontSize ?? 16));
      expect(superscript.style?.fontSize, lessThan(root.style?.fontSize ?? 16));
      expect(subscriptText.style?.backgroundColor, const Color(0x6665C9A5));
      expect(root.toPlainText(), contains('Water H2O and x3'));
      expect(find.byType(SelectableText), findsWidgets);
    } finally {
      await archive.close();
    }
  });

  testWidgets('renders ruby annotations without polluting selectable text',
      (tester) async {
    final bytes = _fixture(
      additionalParagraphMarkup: '''
        <p>Ruby：<ruby>漢字<rp>（</rp><rt>かんじ</rt><rp>）</rp></ruby>。</p>
        <p>分段：<ruby>漢<rt>かん</rt>字<rt>じ</rt></ruby>。</p>
      ''',
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-ruby-annotation-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/ruby.epub',
      'fileName': 'ruby.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);
      final rubyBase = chapter.document.descendants
          .whereType<XmlText>()
          .firstWhere((node) => node.value == '漢字');

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox.expand(
              child: FrameEpubChapterView(
                chapter: chapter,
                resourceLoader: loader,
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      final rubySelectable = tester
          .widgetList<SelectableText>(find.byType(SelectableText))
          .firstWhere(
            (widget) =>
                widget.textSpan?.toPlainText().contains('Ruby：漢字') ?? false,
          );
      final renderedText = rubySelectable.textSpan!;
      expect(
        renderedText.toPlainText(includePlaceholders: false),
        contains('Ruby：漢字。'),
      );
      expect(
        renderedText.toPlainText(includePlaceholders: false),
        isNot(contains('かんじ')),
      );
      expect(find.text('（'), findsNothing);
      expect(find.text('）'), findsNothing);

      final annotations = <FrameEpubRubyAnnotation>[];
      void collect(InlineSpan span) {
        if (span is! TextSpan) return;
        for (final child in span.children ?? const <InlineSpan>[]) {
          if (child is WidgetSpan &&
              child.child is FrameEpubRubyAnnotation) {
            annotations.add(child.child as FrameEpubRubyAnnotation);
          } else {
            collect(child);
          }
        }
      }

      collect(renderedText);
      expect(annotations, hasLength(1));
      expect(annotations.single.annotation.toPlainText(), 'かんじ');
      expect(
        annotations.single.placeholderDimensions.alignment,
        PlaceholderAlignment.aboveBaseline,
      );

      final selection = FrameEpubTextSelectionMapper.map(
        selection: const TextSelection(baseOffset: 0, extentOffset: 3),
        displayedText: '漢字\uFFFC',
        sources: [
          FrameEpubTextRangeSource(
            start: 0,
            end: 2,
            node: rubyBase,
            sourceOffsets: const [0, 1, 2],
          ),
        ],
      );
      expect(selection?.startNode, same(rubyBase));
      expect(selection?.startOffset, 0);
      expect(selection?.endNode, same(rubyBase));
      expect(selection?.endOffset, 2);
      expect(selection?.quote, '漢字');
    } finally {
      await archive.close();
    }
  });

  testWidgets('supports ruby alignment, nested annotation styles and under-position',
      (tester) async {
    final bytes = _fixture(
      additionalParagraphMarkup: '''
        <p><ruby style="ruby-align: start">
          <rb>漢字</rb>
          <rt><span style="color: purple; font-weight: bold">かんじ</span></rt>
        </ruby></p>
        <p><ruby style="ruby-position: under">
          <rb>東</rb><rt>ひがし</rt>
        </ruby></p>
        <p><ruby>漢<rt>かん</rt>字<rt>じ</rt></ruby></p>
      ''',
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-ruby-layout-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/ruby-layout.epub',
      'fileName': 'ruby-layout.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox.expand(
              child: FrameEpubChapterView(
                chapter: chapter,
                resourceLoader: loader,
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      final rubyWidgets = <FrameEpubRubyAnnotation>[];
      void collect(InlineSpan span) {
        if (span is! TextSpan) return;
        for (final child in span.children ?? const <InlineSpan>[]) {
          if (child is WidgetSpan &&
              child.child is FrameEpubRubyAnnotation) {
            rubyWidgets.add(child.child as FrameEpubRubyAnnotation);
          } else {
            collect(child);
          }
        }
      }

      for (final selectable
          in tester.widgetList<SelectableText>(find.byType(SelectableText))) {
        final root = selectable.textSpan;
        if (root != null) collect(root);
      }
      expect(rubyWidgets, hasLength(4));

      final aligned = rubyWidgets.first;
      expect(aligned.rubyAlign, 'start');
      final alignedAnnotation = aligned.annotation as TextSpan;
      final nested = alignedAnnotation.children!.single as TextSpan;
      expect(nested.toPlainText(), 'かんじ');
      expect(nested.style?.color, const Color(0xFF800080));
      expect(nested.style?.fontWeight, FontWeight.bold);

      final under = rubyWidgets[1];
      expect(under.rubyPosition, 'under');
      expect(
        under.placeholderDimensions.alignment,
        PlaceholderAlignment.belowBaseline,
      );
      expect(under.verticalOffset, greaterThan(0));

      final segmented = rubyWidgets.skip(2).toList();
      expect(segmented.map((item) => item.annotation.toPlainText()).toList(),
          ['かん', 'じ']);
      expect(segmented.first.rubyAlign, 'space-around');
      expect(segmented.first.rubyPosition, 'alternate');
      expect(tester.takeException(), isNull);
    } finally {
      await archive.close();
    }
  });

  testWidgets('preserves EPUB ordered and unordered list markers',
      (tester) async {
    tester.view.physicalSize = const Size(1440, 2200);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final bytes = _fixture(
      additionalParagraphMarkup: '''
        <ol style="list-style-type: upper-alpha" start="26">
          <li>字母編號甲</li><li>字母編號乙</li>
        </ol>
        <ol style="list-style-type: lower-roman" start="4">
          <li>羅馬編號</li>
        </ol>
        <ol reversed>
          <li>倒序編號二</li><li>倒序編號一</li>
        </ol>
        <ol><li value="7">指定起點</li><li>接續編號</li></ol>
        <ol type="A" start="28"><li>HTML 型別編號</li></ol>
        <ol style="list-style-type: decimal-leading-zero" start="3">
          <li>補零編號</li>
        </ol>
        <ul style="list-style-type: square"><li>方形項目</li></ul>
      ''',
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-list-marker-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/list-markers.epub',
      'fileName': 'list-markers.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: SizedBox.expand(
            child: FrameEpubChapterView(
              chapter: chapter,
              resourceLoader: loader,
            ),
          ),
        ),
      ));
      await tester.pumpAndSettle();

      expect(find.text('Z.'), findsOneWidget);
      expect(find.text('AA.'), findsOneWidget);
      expect(find.text('iv.'), findsOneWidget);
      expect(find.text('2.'), findsOneWidget);
      expect(find.text('1.'), findsOneWidget);
      expect(find.text('7.'), findsOneWidget);
      expect(find.text('8.'), findsOneWidget);
      expect(find.text('AB.'), findsOneWidget);
      expect(find.text('03.'), findsOneWidget);
      expect(find.text('▪'), findsOneWidget);
    } finally {
      await archive.close();
    }
  });

  testWidgets('restores all highlight colors and underline annotations',
      (tester) async {
    final bytes = _fixture(
      additionalIntroText: ' <span>下劃線測試</span>',
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-annotation-style-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/annotation-style.epub',
      'fileName': 'annotation-style.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);
      final textNodes = chapter.document.descendants.whereType<XmlText>();
      final colorNode =
          textNodes.firstWhere((node) => node.value == 'EPUB');
      final underlineNode =
          textNodes.firstWhere((node) => node.value == '下劃線測試');

      FrameReaderAnnotation annotation({
        required String id,
        required XmlText node,
        required int start,
        required int end,
        required String color,
      }) =>
          FrameReaderAnnotation(
            id: id,
            bookId: book.id,
            type: 'highlight',
            cfi: FrameEpubCfi.createRange(
              book: epub,
              spineIndex: 0,
              startNode: node,
              startOffset: start,
              endNode: node,
              endOffset: end,
            )!,
            quote: node.value.substring(start, end),
            color: color,
          );

      final annotations = [
        annotation(
          id: 'yellow',
          node: colorNode,
          start: 0,
          end: 1,
          color: 'yellow',
        ),
        annotation(
          id: 'violet',
          node: colorNode,
          start: 1,
          end: 2,
          color: 'violet',
        ),
        annotation(
          id: 'mint',
          node: colorNode,
          start: 2,
          end: 3,
          color: 'mint',
        ),
        annotation(
          id: 'rose',
          node: colorNode,
          start: 3,
          end: 4,
          color: 'rose',
        ),
        annotation(
          id: 'underline',
          node: underlineNode,
          start: 0,
          end: underlineNode.value.length,
          color: 'underline',
        ),
      ];

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox.expand(
              child: FrameEpubChapterView(
                chapter: chapter,
                resourceLoader: loader,
                annotations: annotations,
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      final spans = <TextSpan>[];
      void collect(InlineSpan span) {
        if (span is! TextSpan) return;
        spans.add(span);
        for (final child in span.children ?? const <InlineSpan>[]) {
          collect(child);
        }
      }

      for (final selectable
          in tester.widgetList<SelectableText>(find.byType(SelectableText))) {
        final span = selectable.textSpan;
        if (span != null) collect(span);
      }

      TextSpan marked(String text) =>
          spans.firstWhere((span) => span.text == text);

      expect(marked('E').style?.backgroundColor, const Color(0x66F2C94C));
      expect(marked('P').style?.backgroundColor, const Color(0x66A78BFA));
      expect(marked('U').style?.backgroundColor, const Color(0x6665C9A5));
      expect(marked('B').style?.backgroundColor, const Color(0x66E88EAF));
      expect(
        marked('下劃線測試').style?.decoration,
        TextDecoration.underline,
      );
      expect(marked('下劃線測試').style?.decorationThickness, 2.2);
    } finally {
      await archive.close();
    }
  });

  testWidgets('restores a highlight range across inline XHTML text nodes',
      (tester) async {
    final bytes = _fixture();
    final book = FrameBook.fromJson({
      'id': 'chapter-cross-inline-annotation-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/cross-inline.epub',
      'fileName': 'cross-inline.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);
      final nodes = chapter.document.descendants.whereType<XmlText>();
      final startNode =
          nodes.firstWhere((node) => node.value == '這是一段 ');
      final middleNode = nodes.firstWhere((node) => node.value == 'EPUB');
      final endNode = nodes.firstWhere((node) => node.value == ' 文字。');
      final cfi = FrameEpubCfi.createRange(
        book: epub,
        spineIndex: 0,
        startNode: startNode,
        startOffset: 0,
        endNode: endNode,
        endOffset: endNode.value.length,
      )!;

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox.expand(
              child: FrameEpubChapterView(
                chapter: chapter,
                resourceLoader: loader,
                annotations: [
                  FrameReaderAnnotation(
                    id: 'cross-inline-highlight',
                    bookId: book.id,
                    type: 'highlight',
                    cfi: cfi,
                    quote: '${startNode.value}${middleNode.value}${endNode.value}',
                    color: 'rose',
                    createdAt: 30,
                  ),
                ],
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      final rendered = <TextSpan>[];
      void collect(InlineSpan span) {
        if (span is! TextSpan) return;
        rendered.add(span);
        for (final child in span.children ?? const <InlineSpan>[]) {
          collect(child);
        }
      }

      for (final selectable
          in tester.widgetList<SelectableText>(find.byType(SelectableText))) {
        final span = selectable.textSpan;
        if (span != null) collect(span);
      }

      final expectedColor = const Color(0x66E88EAF);
      for (final text in [
        startNode.value,
        middleNode.value,
        endNode.value,
      ]) {
        final span = rendered.firstWhere((candidate) => candidate.text == text);
        expect(span.style?.backgroundColor, expectedColor);
      }
    } finally {
      await archive.close();
    }
  });

  testWidgets('renders EPUB table headers, cells and colspan without overflow',
      (tester) async {
    const table = '''
      <table border="1" style="width:100%;border-color:#665577">
        <thead>
          <tr><th>書名</th><th>作者</th></tr>
        </thead>
        <tbody>
          <tr><td colspan="2">合併欄位內容</td></tr>
          <tr><td>第一本書</td><td>作者甲</td></tr>
          <tr><td>第二本書</td><td>作者乙</td></tr>
        </tbody>
      </table>
    ''';
    final bytes = _fixture(additionalTableMarkup: table);
    final book = FrameBook.fromJson({
      'id': 'chapter-table-layout-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/table.epub',
      'fileName': 'table.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(520, 720);
      tester.view.devicePixelRatio = 1;
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 480,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final semantics = tester.ensureSemantics();
      try {
        await tester.pump();
        final headerFinder = find.bySemanticsLabel('書名');
        expect(headerFinder, findsOneWidget);
        expect(
          tester.getSemantics(headerFinder).getSemanticsData()
              .flagsCollection.isHeader,
          isTrue,
          reason: 'EPUB th cells must expose the semantic header role.',
        );
        final bodyFinder = find.bySemanticsLabel(
          '欄標題：書名；儲存格內容：第一本書',
        );
        expect(bodyFinder, findsOneWidget);
        expect(
          tester.getSemantics(bodyFinder).getSemanticsData()
              .flagsCollection.isHeader,
          isFalse,
          reason: 'Ordinary td cells must not be announced as headers.',
        );
      } finally {
        semantics.dispose();
      }

      expect(find.text('書名'), findsOneWidget);
      expect(find.text('作者'), findsOneWidget);
      expect(find.text('合併欄位內容'), findsOneWidget);
      expect(find.text('第一本書'), findsOneWidget);
      expect(find.text('作者乙'), findsOneWidget);
      expect(find.byType(SingleChildScrollView), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      await archive.close();
    }
  });




  testWidgets(
      'honors table text alignment, vertical alignment, padding and white-space',
      (tester) async {
    const markup = '''
      <table border="1" style="width:100%">
        <tbody>
          <tr>
            <td style="text-align:right;vertical-align:top;padding:0">右側文字</td>
            <td style="text-align:center;vertical-align:bottom;padding:12px">
              <p>底部置中的內容</p>
            </td>
            <td>預設垂直置中</td>
            <td style="white-space:pre-line">甲   乙
  丙</td>
            <td style="white-space:nowrap">不折行文字 https://example.com/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789</td>
            <td style="white-space:pre">前綴  保留空格\r\n第二行  尾端</td>
            <td>較高的第一段<p>較高的第二段</p><p>較高的第三段</p></td>
          </tr>
        </tbody>
      </table>
    ''';
    final bytes = _fixture(additionalTableMarkup: markup);
    final book = FrameBook.fromJson({
      'id': 'chapter-table-text-formatting-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/table-text-formatting.epub',
      'fileName': 'table-text-formatting.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(900, 760);
      tester.view.devicePixelRatio = 1;
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 840,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final selectable = tester.widgetList<SelectableText>(
        find.byType(SelectableText),
      );
      SelectableText findSelectable(String text) => selectable.singleWhere(
            (item) => item.textSpan?.toPlainText().contains(text) ?? false,
          );

      expect(findSelectable('右側文字').textAlign, TextAlign.right);
      expect(findSelectable('底部置中的內容').textAlign, TextAlign.center);
      final preLine = findSelectable('甲 乙');
      expect(preLine.textSpan?.toPlainText(), '甲 乙\n 丙');

      final noWrapText = findSelectable('不折行文字');
      expect(
        noWrapText.textSpan?.toPlainText(),
        '不折行文字 https://example.com/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
      );
      final noWrapScrolls = tester
          .widgetList<SingleChildScrollView>(
            find.byType(SingleChildScrollView),
          )
          .where(
            (scroll) =>
                scroll.scrollDirection == Axis.horizontal &&
                scroll.child is Actions &&
                (scroll.child as Actions).child is SelectableText,
          )
          .toList(growable: false);
      expect(noWrapScrolls, hasLength(2),
          reason: 'nowrap and pre content must each have a horizontal viewport.');

      final preformatted = findSelectable('前綴');
      expect(
        preformatted.textSpan?.toPlainText(),
        '前綴  保留空格\n第二行  尾端',
      );

      final alignments = tester
          .widgetList<Align>(find.byType(Align))
          .map((widget) => widget.alignment)
          .toList(growable: false);
      expect(alignments, contains(Alignment.topLeft));
      expect(alignments, contains(Alignment.bottomLeft));
      expect(alignments, contains(Alignment.centerLeft));

      final zeroPadding = find.ancestor(
        of: find.text('右側文字'),
        matching: find.byWidgetPredicate(
          (widget) => widget is Padding && widget.padding == EdgeInsets.zero,
        ),
      );
      expect(zeroPadding, findsOneWidget);
      expect(find.text('右側文字'), findsOneWidget);
      expect(find.text('預設垂直置中'), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      await archive.close();
    }
  });

  testWidgets('honors EPUB border-collapse and border-spacing declarations',
      (tester) async {
    const markup = '''
      <table border="1" style="border-collapse:separate;border-spacing:12px 8px">
        <tr><td>分離一</td><td>分離二</td></tr>
        <tr><td>分離三</td><td>分離四</td></tr>
      </table>
      <table border="1" style="border-collapse:collapse;border-spacing:20px">
        <tr><td>合併一</td><td>合併二</td></tr>
        <tr><td>合併三</td><td>合併四</td></tr>
      </table>
    ''';
    final bytes = _fixture(additionalTableMarkup: markup);
    final book = FrameBook.fromJson({
      'id': 'chapter-table-border-spacing-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/table-border-spacing.epub',
      'fileName': 'table-border-spacing.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(720, 720);
      tester.view.devicePixelRatio = 1;
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 600,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final grids = tester.widgetList<FrameEpubTableGrid>(
        find.byType(FrameEpubTableGrid),
      ).toList(growable: false);
      expect(grids, hasLength(2));
      expect(grids[0].columnSpacing, 12);
      expect(grids[0].rowSpacing, 8);
      expect(grids[1].columnSpacing, 0);
      expect(grids[1].rowSpacing, 0);
      expect(find.text('分離一'), findsOneWidget);
      expect(find.text('合併一'), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      await archive.close();
    }
  });

  testWidgets('honors EPUB col and colgroup width declarations',
      (tester) async {
    const table = '''
      <table border="1" style="width:100%">
        <colgroup span="1" width="20%"></colgroup>
        <colgroup>
          <col width="30%"/>
          <col style="width:50%"/>
        </colgroup>
        <thead><tr><th>窄欄</th><th>中欄</th><th>寬欄</th></tr></thead>
        <tbody><tr><td>短資料</td><td>中等長度資料</td><td>這是一段較長的欄位內容</td></tr></tbody>
      </table>
    ''';
    final bytes = _fixture(additionalTableMarkup: table);
    final book = FrameBook.fromJson({
      'id': 'chapter-table-column-width-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/table-column-width.epub',
      'fileName': 'table-column-width.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(720, 720);
      tester.view.devicePixelRatio = 1;
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 600,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final grid = tester.widget<FrameEpubTableGrid>(
        find.byType(FrameEpubTableGrid),
      );
      expect(grid.columnWidths, hasLength(3));
      expect(grid.columnWidths[0] / grid.columnWidths[2], closeTo(0.4, 0.01));
      expect(grid.columnWidths[1] / grid.columnWidths[2], closeTo(0.6, 0.01));
      expect(
        grid.columnWidths.fold<double>(0, (total, width) => total + width),
        closeTo(grid.width, 0.01),
      );
      expect(find.text('窄欄'), findsOneWidget);
      expect(find.text('中欄'), findsOneWidget);
      expect(find.text('寬欄'), findsOneWidget);
      expect(find.text('短資料'), findsOneWidget);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      await archive.close();
    }
  });

  testWidgets(
      'announces related row and column headers for EPUB table cells',
      (tester) async {
    const table = '''
      <table border="1" style="width:100%">
        <colgroup><col span="1"/></colgroup>
        <colgroup><col span="1"/></colgroup>
        <thead>
          <tr>
            <th id="book-title" scope="col" abbr="書名">完整書名</th>
            <th id="book-author" scope="col">作者</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th id="first-book" scope="row">第一本</th>
            <td headers="book-title first-book">
              <a href="chapter.xhtml#inside">作者甲</a>
            </td>
          </tr>
        </tbody>
      </table>
    ''';
    final bytes = _fixture(additionalTableMarkup: table);
    final book = FrameBook.fromJson({
      'id': 'chapter-table-header-relations-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/table-header-relations.epub',
      'fileName': 'table-header-relations.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);
      String? openedLink;

      tester.view.physicalSize = const Size(640, 900);
      tester.view.devicePixelRatio = 1;
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 600,
            onInternalLink: (href) => openedLink = href,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final semantics = tester.ensureSemantics();
      try {
        await tester.pump();
        final dataCellFinder = find.bySemanticsLabel(
          '欄標題：書名；列標題：第一本；儲存格內容：作者甲',
        );
        expect(dataCellFinder, findsOneWidget);
        final dataCell = tester.getSemantics(dataCellFinder).getSemanticsData();
        expect(dataCell.flagsCollection.isHeader, isFalse);

        final linkFinder = find.bySemanticsLabel('作者甲');
        expect(linkFinder, findsOneWidget);
        final linkNode = tester.getSemantics(linkFinder);
        final linkData = linkNode.getSemanticsData();
        expect(linkData.flagsCollection.isLink, isTrue);
        expect(linkData.hasAction(SemanticsAction.tap), isTrue);
        expect(
          tester.getSemantics(find.bySemanticsLabel('完整書名'))
              .getSemanticsData()
              .flagsCollection.isHeader,
          isTrue,
        );

        await tester.tap(linkFinder);
        await tester.pumpAndSettle();
        expect(openedLink, 'chapter.xhtml#inside');
      } finally {
        semantics.dispose();
      }

      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      await archive.close();
    }
  });

  testWidgets(
      'keeps rowspan zero inside its EPUB table row group',
      (tester) async {
    const table = '''
      <table border="1" style="width:100%">
        <tbody>
          <tr>
            <td rowspan="0">甲群組合併儲存格</td>
            <td>甲群組第一列</td>
          </tr>
          <tr><td>甲群組第二列</td></tr>
        </tbody>
        <tbody>
          <tr><td>乙群組第一欄</td><td>乙群組第一列</td></tr>
          <tr><td>乙群組第二欄</td><td>乙群組第二列</td></tr>
        </tbody>
      </table>
    ''';
    final bytes = _fixture(additionalTableMarkup: table);
    final book = FrameBook.fromJson({
      'id': 'chapter-table-rowspan-zero-group-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/table-rowspan-zero.epub',
      'fileName': 'table-rowspan-zero.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(640, 900);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 600,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final spanningCell = find.ancestor(
        of: find.text('甲群組合併儲存格'),
        matching: find.byType(DecoratedBox),
      );
      final firstRowCell = find.ancestor(
        of: find.text('甲群組第一列'),
        matching: find.byType(DecoratedBox),
      );
      final secondRowCell = find.ancestor(
        of: find.text('甲群組第二列'),
        matching: find.byType(DecoratedBox),
      );
      final nextGroupCell = find.ancestor(
        of: find.text('乙群組第一列'),
        matching: find.byType(DecoratedBox),
      );
      expect(spanningCell, findsOneWidget);
      expect(firstRowCell, findsOneWidget);
      expect(secondRowCell, findsOneWidget);
      expect(nextGroupCell, findsOneWidget);

      final spanningRect = tester.getRect(spanningCell);
      final firstRowRect = tester.getRect(firstRowCell);
      final secondRowRect = tester.getRect(secondRowCell);
      final nextGroupRect = tester.getRect(nextGroupCell);

      expect(spanningRect.top, closeTo(firstRowRect.top, 0.6));
      expect(spanningRect.bottom, closeTo(secondRowRect.bottom, 0.6));
      expect(nextGroupRect.top, closeTo(secondRowRect.bottom, 0.6));
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      await archive.close();
    }
  });

  testWidgets(
      'keeps table column widths aligned when rowspan precedes a colspan',
      (tester) async {
    const table = '''
      <table border="1" style="width:100%">
        <tbody>
          <tr>
            <td rowspan="2">固定欄位</td>
            <td>第二欄</td>
            <td>第三欄</td>
          </tr>
          <tr>
            <td colspan="2">跨欄內容</td>
            <td>第四欄</td>
          </tr>
        </tbody>
      </table>
    ''';
    final bytes = _fixture(additionalTableMarkup: table);
    final book = FrameBook.fromJson({
      'id': 'chapter-table-rowspan-colspan-grid-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/table-rowspan-colspan.epub',
      'fileName': 'table-rowspan-colspan.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(640, 720);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 600,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      expect(find.text('固定欄位'), findsOneWidget);
      expect(find.text('第二欄'), findsOneWidget);
      expect(find.text('第三欄'), findsOneWidget);
      expect(find.text('跨欄內容'), findsOneWidget);
      expect(find.text('第四欄'), findsOneWidget);

      final mergedCell = find.ancestor(
        of: find.text('跨欄內容'),
        matching: find.byType(DecoratedBox),
      );
      final fourthCell = find.ancestor(
        of: find.text('第四欄'),
        matching: find.byType(DecoratedBox),
      );
      expect(mergedCell, findsOneWidget);
      expect(fourthCell, findsOneWidget);
      final mergedWidth = tester.getSize(mergedCell).width;
      final fourthWidth = tester.getSize(fourthCell).width;
      expect(
        mergedWidth,
        closeTo(fourthWidth * 2, 1.5),
        reason: 'A two-column cell must use exactly two of the table tracks.',
      );
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      await archive.close();
    }
  });

  testWidgets('rowspan cell stretches across the full height of both rows',
      (tester) async {
    final spanningText = List.filled(150, '跨列內容').join('，');
    final table = '''
      <table border="1" style="width:100%">
        <tbody>
          <tr>
            <td rowspan="2">$spanningText</td>
            <td>第一列短內容</td>
          </tr>
          <tr>
            <td>第二列短內容</td>
          </tr>
        </tbody>
      </table>
    ''';
    final bytes = _fixture(additionalTableMarkup: table);
    final book = FrameBook.fromJson({
      'id': 'chapter-table-rowspan-height-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/table-rowspan-height.epub',
      'fileName': 'table-rowspan-height.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(640, 900);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 600,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      expect(find.text(spanningText), findsOneWidget);
      expect(find.text('第一列短內容'), findsOneWidget);
      expect(find.text('第二列短內容'), findsOneWidget);
      final spanningCell = find.ancestor(
        of: find.text(spanningText),
        matching: find.byType(DecoratedBox),
      );
      final firstRowCell = find.ancestor(
        of: find.text('第一列短內容'),
        matching: find.byType(DecoratedBox),
      );
      final secondRowCell = find.ancestor(
        of: find.text('第二列短內容'),
        matching: find.byType(DecoratedBox),
      );
      final spanningRect = tester.getRect(spanningCell);
      final firstRowRect = tester.getRect(firstRowCell);
      final secondRowRect = tester.getRect(secondRowCell);

      expect(spanningRect.top, closeTo(firstRowRect.top, 0.6));
      expect(secondRowRect.top, closeTo(firstRowRect.bottom, 0.6));
      expect(spanningRect.bottom, closeTo(secondRowRect.bottom, 0.6));
      expect(spanningRect.height, greaterThan(firstRowRect.height));
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      await archive.close();
    }
  });

  testWidgets(
      'measures rowspan cells with paragraphs, lists and tappable footnotes',
      (tester) async {
    final spanningText = List.filled(48, '跨列資料').join('，');
    final table = '''
      <table border="1" style="width:100%">
        <tbody>
          <tr>
            <td rowspan="2">
              <p>合併儲存格導言</p>
              <p>$spanningText</p>
              <p><a epub:type="noteref" href="#footnote-1">[表格註腳]</a></p>
            </td>
            <td>
              <p>第一列標題</p>
              <ul><li>第一列項目 A</li><li>第一列項目 B</li></ul>
            </td>
          </tr>
          <tr>
            <td>
              <p>第二列標題</p>
              <ol><li>第二列項目 A</li><li>第二列項目 B</li></ol>
            </td>
          </tr>
        </tbody>
      </table>
    ''';
    final bytes = _fixture(additionalTableMarkup: table);
    final book = FrameBook.fromJson({
      'id': 'chapter-table-rowspan-rich-content-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/table-rowspan-rich-content.epub',
      'fileName': 'table-rowspan-rich-content.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    FrameEpubFootnote? openedFootnote;
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(640, 1100);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 600,
            onFootnote: (footnote, _) => openedFootnote = footnote,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      expect(find.text('合併儲存格導言'), findsOneWidget);
      expect(find.text(spanningText), findsOneWidget);
      expect(find.text('第一列項目 A'), findsOneWidget);
      expect(find.text('第二列項目 B'), findsOneWidget);

      final spanningCell = find.ancestor(
        of: find.text('合併儲存格導言'),
        matching: find.byType(DecoratedBox),
      );
      final firstRowCell = find.ancestor(
        of: find.text('第一列標題'),
        matching: find.byType(DecoratedBox),
      );
      final secondRowCell = find.ancestor(
        of: find.text('第二列標題'),
        matching: find.byType(DecoratedBox),
      );
      final spanningRect = tester.getRect(spanningCell);
      final firstRowRect = tester.getRect(firstRowCell);
      final secondRowRect = tester.getRect(secondRowCell);

      expect(spanningRect.top, closeTo(firstRowRect.top, 0.6));
      expect(secondRowRect.top, closeTo(firstRowRect.bottom, 0.6));
      expect(spanningRect.bottom, closeTo(secondRowRect.bottom, 0.6));
      expect(spanningRect.height, greaterThan(firstRowRect.height));
      expect(tester.takeException(), isNull);

      await _tapInlineLink(
        tester,
        paragraphContains: '[表格註腳]',
        linkText: '[表格註腳]',
      );
      await tester.pumpAndSettle();
      expect(openedFootnote?.title, '註腳');
      expect(openedFootnote?.content, '這是註腳的內文。');
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      await archive.close();
    }
  });

  testWidgets(
      'reflows a rowspan cell after its embedded image finishes loading',
      (tester) async {
    const table = '''
      <table border="1" style="width:100%">
        <tbody>
          <tr>
            <td rowspan="2">
              <p>圖片儲存格上方</p>
              <img src="../Images/tall.png" alt="跨列插圖"
                width="60" style="display:block"/>
              <p>圖片儲存格下方</p>
            </td>
            <td><p>圖片列第一格</p></td>
          </tr>
          <tr>
            <td><p>圖片列第二格</p></td>
          </tr>
        </tbody>
      </table>
    ''';
    final bytes = _fixture(
      additionalTableMarkup: table,
      includeInlineImage: true,
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-table-rowspan-image-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/table-rowspan-image.epub',
      'fileName': 'table-rowspan-image.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(640, 900);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 600,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final imageFinder = find.byWidgetPredicate(
        (widget) => widget is Image && widget.semanticLabel == '跨列插圖',
      );
      expect(imageFinder, findsOneWidget);
      final imageWidget = tester.widget<Image>(imageFinder);
      await tester.runAsync(() async {
        await precacheImage(
          imageWidget.image,
          tester.element(imageFinder),
        );
      });
      await tester.pumpAndSettle();
      expect(
        tester.widget<FrameEpubTableGrid>(find.byType(FrameEpubTableGrid))
            .layoutRevision,
        greaterThan(0),
        reason: 'Decoded image frames must invalidate rowspan row heights.',
      );
      expect(imageWidget.width, closeTo(60, 0.01));
      final imageRect = tester.getRect(imageFinder);
      expect(imageRect.width, closeTo(60, 1));
      expect(imageRect.height, closeTo(140, 1));
      final spanningCell = find.ancestor(
        of: find.text('圖片儲存格上方'),
        matching: find.byType(DecoratedBox),
      );
      final firstRowCell = find.ancestor(
        of: find.text('圖片列第一格'),
        matching: find.byType(DecoratedBox),
      );
      final secondRowCell = find.ancestor(
        of: find.text('圖片列第二格'),
        matching: find.byType(DecoratedBox),
      );
      final spanningRect = tester.getRect(spanningCell);
      final firstRowRect = tester.getRect(firstRowCell);
      final secondRowRect = tester.getRect(secondRowCell);

      expect(spanningRect.top, closeTo(firstRowRect.top, 0.6));
      expect(secondRowRect.top, closeTo(firstRowRect.bottom, 0.6));
      expect(spanningRect.bottom, closeTo(secondRowRect.bottom, 0.6));
      expect(spanningRect.height, greaterThan(imageRect.height));
      expect(imageRect.top, greaterThan(spanningRect.top));
      expect(imageRect.bottom, lessThan(spanningRect.bottom));
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      await archive.close();
    }
  });


  testWidgets(
      'reflows a rowspan cell after its embedded SVG finishes loading',
      (tester) async {
    const table = '''
      <table border="1" style="width:100%">
        <tbody>
          <tr>
            <td rowspan="2">
              <p>SVG 儲存格上方</p>
              <img src="../Images/diagram.svg" alt="跨列 SVG"
                width="120" height="60" style="display:block"/>
              <p>SVG 儲存格下方</p>
            </td>
            <td><p>SVG 列第一格</p></td>
          </tr>
          <tr>
            <td><p>SVG 列第二格</p></td>
          </tr>
        </tbody>
      </table>
    ''';
    final bytes = _fixture(
      additionalTableMarkup: table,
      includeExternalSvg: true,
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-table-rowspan-svg-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/table-rowspan-svg.epub',
      'fileName': 'table-rowspan-svg.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(640, 900);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 600,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final svgFinder = find.byWidgetPredicate(
        (widget) =>
            widget is SvgPicture && widget.semanticsLabel == '跨列 SVG',
      );
      expect(svgFinder, findsOneWidget);
      final svgWidget = tester.widget<SvgPicture>(svgFinder);
      expect(svgWidget.width, closeTo(120, 1));
      expect(svgWidget.height, closeTo(60, 1));
      final svgRect = tester.getRect(svgFinder);
      expect(svgRect.width, closeTo(120, 1));
      expect(svgRect.height, closeTo(60, 1));

      expect(
        tester.widget<FrameEpubTableGrid>(find.byType(FrameEpubTableGrid))
            .layoutRevision,
        greaterThan(0),
        reason: 'Loaded SVG content must invalidate rowspan row heights.',
      );
      final spanningCell = find.ancestor(
        of: find.text('SVG 儲存格上方'),
        matching: find.byType(DecoratedBox),
      );
      final firstRowCell = find.ancestor(
        of: find.text('SVG 列第一格'),
        matching: find.byType(DecoratedBox),
      );
      final secondRowCell = find.ancestor(
        of: find.text('SVG 列第二格'),
        matching: find.byType(DecoratedBox),
      );
      final spanningRect = tester.getRect(spanningCell);
      final firstRowRect = tester.getRect(firstRowCell);
      final secondRowRect = tester.getRect(secondRowCell);

      expect(spanningRect.top, closeTo(firstRowRect.top, 0.6));
      expect(secondRowRect.top, closeTo(firstRowRect.bottom, 0.6));
      expect(spanningRect.bottom, closeTo(secondRowRect.bottom, 0.6));
      expect(spanningRect.height, greaterThan(svgRect.height));
      expect(svgRect.top, greaterThan(spanningRect.top));
      expect(svgRect.bottom, lessThan(spanningRect.bottom));
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
      loader.dispose();
    } finally {
      await archive.close();
    }
  });

  testWidgets(
      'reflows mixed rowspan content with multiple images and a corrupt image',
      (tester) async {
    final longText = List.filled(
      18,
      '圖片與文字混排時，跨列儲存格仍必須依照實際內容計算高度。',
    ).join();
    final table = '''
      <table border="1" style="width:100%">
        <tbody>
          <tr>
            <td rowspan="3">
              <p>多媒體跨列儲存格</p>
              <img src="../Images/tall.png" alt="第一張跨列插圖"
                width="60" style="display:block"/>
              <p>$longText</p>
              <ul>
                <li>圖片後的清單項目一</li>
                <li>圖片後的清單項目二</li>
              </ul>
              <img src="../Images/small.png" alt="第二張跨列插圖"
                width="32" style="display:block"/>
              <p>損毀圖片之前的內容</p>
              <img src="../Images/corrupt.png" alt="損毀的跨列插圖"
                width="40" style="display:block"/>
              <p>跨列儲存格結尾</p>
            </td>
            <td><p>混排測試第一列</p><ul><li>第一列項目</li></ul></td>
          </tr>
          <tr>
            <td><p>混排測試第二列</p><ol><li>第二列項目</li></ol></td>
          </tr>
          <tr>
            <td><p>混排測試第三列</p><p>第三列補充文字</p></td>
          </tr>
        </tbody>
      </table>
    ''';
    final bytes = _fixture(
      additionalTableMarkup: table,
      includeInlineImage: true,
      includeSecondaryInlineImage: true,
      includeCorruptInlineImage: true,
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-table-rowspan-mixed-images-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/table-rowspan-mixed-images.epub',
      'fileName': 'table-rowspan-mixed-images.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(680, 1120);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 640,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      Finder imageByAlt(String alt) => find.byWidgetPredicate(
            (widget) => widget is Image && widget.semanticLabel == alt,
          );

      final firstImageFinder = imageByAlt('第一張跨列插圖');
      final secondImageFinder = imageByAlt('第二張跨列插圖');
      final corruptImageFinder = imageByAlt('損毀的跨列插圖');
      expect(firstImageFinder, findsOneWidget);
      expect(secondImageFinder, findsOneWidget);
      expect(corruptImageFinder, findsOneWidget);

      await tester.runAsync(() async {
        for (final finder in [firstImageFinder, secondImageFinder]) {
          final image = tester.widget<Image>(finder);
          await precacheImage(image.image, tester.element(finder));
        }
      });
      await tester.pumpAndSettle();

      expect(find.text(longText), findsOneWidget);
      expect(find.text('圖片後的清單項目一'), findsOneWidget);
      expect(find.text('圖片後的清單項目二'), findsOneWidget);
      expect(find.byIcon(Icons.broken_image_outlined), findsOneWidget);

      final grid = tester.widget<FrameEpubTableGrid>(
        find.byType(FrameEpubTableGrid),
      );
      expect(
        grid.layoutRevision,
        greaterThanOrEqualTo(3),
        reason: 'Each decoded or failed image must invalidate the table layout.',
      );

      final firstImage = tester.widget<Image>(firstImageFinder);
      expect(firstImage.width, closeTo(60, 0.01));
      final firstImageRect = tester.getRect(firstImageFinder);
      expect(firstImageRect.width, closeTo(60, 1));
      expect(firstImageRect.height, closeTo(140, 1));

      final secondImage = tester.widget<Image>(secondImageFinder);
      expect(secondImage.width, closeTo(32, 0.01));
      final secondImageRect = tester.getRect(secondImageFinder);
      expect(secondImageRect.width, closeTo(32, 1));
      expect(secondImageRect.height, closeTo(32, 1));

      final spanningCell = find.ancestor(
        of: find.text('多媒體跨列儲存格'),
        matching: find.byType(DecoratedBox),
      );
      final firstRowCell = find.ancestor(
        of: find.text('混排測試第一列'),
        matching: find.byType(DecoratedBox),
      );
      final secondRowCell = find.ancestor(
        of: find.text('混排測試第二列'),
        matching: find.byType(DecoratedBox),
      );
      final thirdRowCell = find.ancestor(
        of: find.text('混排測試第三列'),
        matching: find.byType(DecoratedBox),
      );
      final spanningRect = tester.getRect(spanningCell);
      final firstRowRect = tester.getRect(firstRowCell);
      final secondRowRect = tester.getRect(secondRowCell);
      final thirdRowRect = tester.getRect(thirdRowCell);
      final brokenIconRect = tester.getRect(
        find.byIcon(Icons.broken_image_outlined),
      );

      expect(spanningRect.top, closeTo(firstRowRect.top, 0.6));
      expect(secondRowRect.top, closeTo(firstRowRect.bottom, 0.6));
      expect(thirdRowRect.top, closeTo(secondRowRect.bottom, 0.6));
      expect(spanningRect.bottom, closeTo(thirdRowRect.bottom, 0.6));
      expect(firstImageRect.top, greaterThan(spanningRect.top));
      expect(secondImageRect.bottom, lessThan(spanningRect.bottom));
      expect(brokenIconRect.overlaps(spanningRect), isTrue);
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      await archive.close();
    }
  });


  testWidgets(
      'preserves a paginated CFI anchor when a table image decodes late',
      (tester) async {
    final prefix = List.filled(
      42,
      '圖片尚未完成解碼時，分頁位置也必須維持穩定。每段文字都用來增加前置頁面。',
    ).join();
    const targetText = '圖片解碼後仍須停留在這段表格文字。';
    const table = '''
      <table border="1" style="width:100%">
        <tbody>
          <tr>
            <td rowspan="2">
              <p>跨列儲存格上方文字</p>
              <img src="../Images/tall.png" alt="分頁延遲載入圖片"
                width="60" style="display:block"/>
              <p id="image-page-target">$targetText</p>
            </td>
            <td><p>延遲圖片測試第一列</p></td>
          </tr>
          <tr>
            <td><p>延遲圖片測試第二列</p></td>
          </tr>
        </tbody>
      </table>
    ''';
    final bytes = _fixture(
      additionalIntroText: prefix,
      additionalTableMarkup: table,
      includeInlineImage: true,
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-table-paginated-late-image-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/table-paginated-late-image.epub',
      'fileName': 'table-paginated-late-image.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final pageController = PageController();
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);
      final targetElement = chapter.document.descendants
          .whereType<XmlElement>()
          .firstWhere(
            (element) => element.getAttribute('id') == 'image-page-target',
          );
      final targetTextNode = targetElement.children.whereType<XmlText>().single;
      expect(targetTextNode.value, targetText);

      tester.view.physicalSize = const Size(420, 560);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: FrameEpubChapterView(
              chapter: chapter,
              resourceLoader: loader,
              paginated: true,
              pageController: pageController,
              initialTextNode: targetTextNode,
              initialTextOffset: 3,
              initialScrollFraction: 0,
              restoreRevision: 1,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(pageController.hasClients, isTrue);
      expect(
        pageController.page,
        greaterThan(0),
        reason: 'The initial CFI target must be restored beyond the first page.',
      );
      expect(find.text(targetText), findsOneWidget);

      final imageFinder = find.byWidgetPredicate(
        (widget) => widget is Image && widget.semanticLabel == '分頁延遲載入圖片',
      );
      expect(imageFinder, findsOneWidget);
      final image = tester.widget<Image>(imageFinder);
      await tester.runAsync(() async {
        await precacheImage(image.image, tester.element(imageFinder));
      });
      await tester.pumpAndSettle();

      expect(
        tester.widget<FrameEpubTableGrid>(find.byType(FrameEpubTableGrid))
            .layoutRevision,
        greaterThan(0),
        reason: 'The decoded table image must invalidate its measured row heights.',
      );
      expect(
        pageController.page,
        greaterThan(0),
        reason: 'Late image remeasurement must not restore the reader to page zero.',
      );
      expect(find.text(targetText), findsOneWidget);
      final targetRect = tester.getRect(find.text(targetText));
      final pageRect = tester.getRect(find.byType(PageView));
      expect(
        pageRect.overlaps(targetRect),
        isTrue,
        reason: 'The original CFI target must remain visible after re-pagination.',
      );
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      pageController.dispose();
      await archive.close();
    }
  });

  testWidgets(
      'opens an internal EPUB link when its linked image is tapped inside a table',
      (tester) async {
    const table = '''
      <table border="1" style="width:100%">
        <tbody>
          <tr>
            <td>
              <p>
                <a href="chapter.xhtml#inside">
                  <img src="../Images/tall.png" alt="可點擊的表格圖片"
                    width="60"/>
                </a>
              </p>
            </td>
            <td><p>圖片連結旁的表格文字</p></td>
          </tr>
        </tbody>
      </table>
    ''';
    final bytes = _fixture(
      additionalTableMarkup: table,
      includeInlineImage: true,
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-table-image-link-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/table-image-link.epub',
      'fileName': 'table-image-link.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    String? openedLink;
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(640, 900);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            contentMaxWidth: 600,
            onInternalLink: (href) => openedLink = href,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final imageFinder = find.byWidgetPredicate(
        (widget) => widget is Image && widget.semanticLabel == '可點擊的表格圖片',
      );
      expect(imageFinder, findsOneWidget);
      final semantics = tester.ensureSemantics();
      final linkSemanticsFinder =
          find.bySemanticsLabel('可點擊的表格圖片');
      try {
        await tester.pump();
        expect(linkSemanticsFinder, findsOneWidget);
        final linkSemantics =
            tester.getSemantics(linkSemanticsFinder).getSemanticsData();
        expect(
          linkSemantics.label,
          '可點擊的表格圖片',
          reason: 'The link must expose the image alt text as its accessible name.',
        );
        expect(
          linkSemantics.flagsCollection.isLink,
          isTrue,
          reason: 'The EPUB anchor must expose the semantic link role.',
        );
        expect(
          linkSemantics.hasAction(SemanticsAction.tap),
          isTrue,
          reason: 'Assistive technology must be able to activate the EPUB link.',
        );

        await tester.tap(linkSemanticsFinder);
        await tester.pumpAndSettle();

        expect(
          openedLink,
          'chapter.xhtml#inside',
          reason: 'A linked image inside a table cell must activate its anchor.',
        );
        expect(find.text('圖片連結旁的表格文字'), findsOneWidget);
        expect(tester.takeException(), isNull);
      } finally {
        semantics.dispose();
      }

      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      await archive.close();
    }
  });

  testWidgets('keeps long EPUB tables bounded within a paginated page',
      (tester) async {
    final rowText = List.filled(24, '表格文字內容').join('、');
    final rows = List.generate(
      24,
      (index) => '<tr><td>章節 $index</td><td>$rowText</td></tr>',
    ).join();
    final bytes = _fixture(additionalTableMarkup: '<table border="1">$rows</table>');
    final book = FrameBook.fromJson({
      'id': 'chapter-table-pagination-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/table-pagination.epub',
      'fileName': 'table-pagination.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final pageController = PageController();
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(320, 220);
      tester.view.devicePixelRatio = 1;
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            paginated: true,
            pageController: pageController,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      expect(find.byType(PageView), findsOneWidget);
      expect(pageController.hasClients, isTrue);
      final pageCount =
          (pageController.position.maxScrollExtent /
                  pageController.position.viewportDimension)
              .round() +
          1;
      var tableVisible = false;
      for (var page = 0; page < pageCount; page++) {
        pageController.jumpToPage(page);
        await tester.pumpAndSettle();
        if (find.text('章節 0').evaluate().isNotEmpty) {
          tableVisible = true;
          break;
        }
      }

      expect(tableVisible, isTrue);
      expect(find.byType(SingleChildScrollView), findsWidgets);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      pageController.dispose();
      await archive.close();
    }
  });

  testWidgets('fixed-layout renderer supports fit-width and fit-page modes',
      (tester) async {
    final bytes = _fixture(fixedLayout: true);
    final book = FrameBook.fromJson({
      'id': 'fixed-layout-comic-fit-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/comic.epub',
      'fileName': 'comic.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      expect(epub.isFixedLayout, isTrue);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(420, 620);
      tester.view.devicePixelRatio = 1;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox.expand(
            child: FrameEpubChapterView(
              chapter: chapter,
              resourceLoader: loader,
              fixedLayout: true,
              fixedLayoutImageFit: 'fit-width',
              fixedLayoutAllowZoom: false,
              fixedLayoutBackdropDecoration: const BoxDecoration(
                gradient: LinearGradient(
                  colors: [Color(0xFF76543A), Color(0xFF30241E)],
                ),
              ),
            ),
          ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.byType(Image), findsOneWidget);
      final fitWidthSize = tester.getSize(find.byType(Image));
      expect(fitWidthSize.width, closeTo(420, 1));
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox.expand(
            child: FrameEpubChapterView(
              chapter: chapter,
              resourceLoader: loader,
              fixedLayout: true,
              fixedLayoutImageFit: 'fit-page',
              fixedLayoutAllowZoom: true,
            ),
          ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.byType(Image), findsOneWidget);
      final fitPageSize = tester.getSize(find.byType(Image));
      expect(fitPageSize.width, closeTo(420, 1));
      expect(fitPageSize.height, closeTo(620, 1));
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      await archive.close();
    }
  });

  testWidgets('fixed-layout renderer resolves percentage image and SVG dimensions against the viewport',
      (tester) async {
    final bytes = _fixture(
      fixedLayout: true,
      fixedLayoutImageStyle: 'width:50%;height:25%',
      fixedLayoutAdditionalMarkup: '''
        <img
          src="../Images/diagram.svg"
          alt="固定版面 SVG"
          style="width:25%;height:40%"
        />
      ''',
      includeExternalSvg: true,
    );
    final book = FrameBook.fromJson({
      'id': 'fixed-layout-percentage-images-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/percentage-images.epub',
      'fileName': 'percentage-images.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(420, 620);
      tester.view.devicePixelRatio = 1;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox.expand(
              child: FrameEpubChapterView(
                chapter: chapter,
                resourceLoader: loader,
                fixedLayout: true,
                fixedLayoutImageFit: 'fit-page',
                fixedLayoutAllowZoom: false,
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      final raster = find.byType(Image);
      final svg = find.byType(SvgPicture);
      expect(raster, findsOneWidget);
      expect(svg, findsOneWidget);
      expect(tester.getSize(raster).width, closeTo(210, 1));
      expect(tester.getSize(raster).height, closeTo(155, 1));
      final svgWidget = tester.widget<SvgPicture>(svg);
      expect(svgWidget.width, closeTo(105, 1));
      expect(svgWidget.height, closeTo(248, 1));
      expect(tester.getSize(svg).width, closeTo(105, 1));
      expect(tester.getSize(svg).height, closeTo(248, 1));
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
      loader.dispose();
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      await archive.close();
    }
  });

  testWidgets('paginated renderer lays out XHTML as horizontal pages', (tester) async {
    final bytes = _fixture();
    final book = FrameBook.fromJson({
      'id': 'chapter-pagination-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/pagination.epub',
      'fileName': 'pagination.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final pageController = PageController();
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(320, 220);
      tester.view.devicePixelRatio = 1;
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            paginated: true,
            pageController: pageController,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      expect(find.byType(PageView), findsOneWidget);
      expect(find.byType(SelectableText), findsWidgets);
      expect(pageController.hasClients, isTrue);
      expect(pageController.position.maxScrollExtent, greaterThan(0));
      final nextPage = pageController.nextPage(
        duration: const Duration(milliseconds: 1),
        curve: Curves.linear,
      );
      await tester.pumpAndSettle();
      await nextPage;
      expect(pageController.page, 1);

      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      pageController.dispose();
      await archive.close();
    }
  });



  testWidgets('honors EPUB forced page breaks and legacy aliases',
      (tester) async {
    final bytes = _fixture(
      additionalParagraphMarkup: '''
        <p>強制換頁之前</p>
        <p style="break-before: page">新 CSS 換頁之後</p>
        <p style="page-break-after: always">舊版 CSS 換頁之前</p>
        <p>舊版 CSS 換頁之後</p>
      ''',
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-css-page-break-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/css-page-break.epub',
      'fileName': 'css-page-break.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final pageController = PageController();
    FrameEpubResourceLoader? loader;
    try {
      final epub = await const FrameEpubParser().parse(archive);
      loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(320, 220);
      tester.view.devicePixelRatio = 1;
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            paginated: true,
            pageController: pageController,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      expect(find.byType(PageView), findsOneWidget);
      expect(pageController.hasClients, isTrue);
      expect(
        pageController.position.maxScrollExtent,
        greaterThanOrEqualTo(
          pageController.position.viewportDimension * 2 - 1,
        ),
      );
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      loader?.dispose();
      pageController.dispose();
      await archive.close();
    }
  });

  testWidgets('keeps break-inside avoid EPUB paragraphs as one text fragment',
      (tester) async {
    final longText = List.filled(90, '這段文字應完整保留在同一個區塊。').join();
    final bytes = _fixture(
      additionalParagraphMarkup: '''
        <p style="break-inside: avoid">$longText</p>
      ''',
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-css-break-inside-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/css-break-inside.epub',
      'fileName': 'css-break-inside.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final pageController = PageController();
    FrameEpubResourceLoader? loader;
    try {
      final epub = await const FrameEpubParser().parse(archive);
      loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(320, 220);
      tester.view.devicePixelRatio = 1;
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            paginated: true,
            pageController: pageController,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final lastPage = (pageController.position.maxScrollExtent /
              pageController.position.viewportDimension)
          .round();
      var matching = <SelectableText>[];
      for (var page = 0; page <= lastPage; page++) {
        pageController.jumpToPage(page);
        await tester.pumpAndSettle();
        matching = tester
            .widgetList<SelectableText>(find.byType(SelectableText))
            .where((item) =>
                item.textSpan?.toPlainText().replaceAll('\u200B', '')
                    .contains(longText) ??
                false)
            .toList();
        if (matching.isNotEmpty) break;
      }
      expect(matching, hasLength(1));
      expect(
        matching.single.textSpan!.toPlainText().replaceAll('\u200B', ''),
        longText,
      );
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      loader?.dispose();
      pageController.dispose();
      await archive.close();
    }
  });

  testWidgets(
      'does not snap back when a live anchor changes after turning a page',
      (tester) async {
    final longText = List.filled(
      80,
      '用來測試 EPUB 分頁位置穩定性的長篇內容。每次翻頁後，閱讀位置會更新，但不應將閱讀器拉回第一頁。',
    ).join();
    final bytes = _fixture(additionalParagraphMarkup: '<p>$longText</p>');
    final book = FrameBook.fromJson({
      'id': 'chapter-pagination-anchor-stability-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/anchor-stability.epub',
      'fileName': 'anchor-stability.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final pageController = PageController();
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);
      final initialAnchor = chapter.document.descendants
          .whereType<XmlElement>()
          .firstWhere((element) => element.name.local == 'h1');
      final laterAnchor = chapter.document.descendants
          .whereType<XmlElement>()
          .firstWhere((element) => element.getAttribute('id') == 'inside');
      final laterPoint = FrameEpubCfi.firstTextPoint(laterAnchor);
      expect(laterPoint, isNotNull);

      tester.view.physicalSize = const Size(320, 220);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      Widget buildReader({
        required XmlElement anchor,
        FrameEpubCfiPoint? textPoint,
        double? scrollFraction,
        int restoreRevision = 0,
      }) =>
          MaterialApp(
            home: Scaffold(
              body: FrameEpubChapterView(
                chapter: chapter,
                resourceLoader: loader,
                paginated: true,
                pageController: pageController,
                initialAnchor: anchor,
                initialTextNode: textPoint?.node,
                initialTextOffset: textPoint?.offset,
                initialScrollFraction: scrollFraction,
                restoreRevision: restoreRevision,
              ),
            ),
          );

      await tester.pumpWidget(buildReader(anchor: initialAnchor));
      await tester.pumpAndSettle();
      expect(pageController.hasClients, isTrue);
      expect(pageController.position.maxScrollExtent, greaterThan(0));

      final nextPage = pageController.nextPage(
        duration: const Duration(milliseconds: 1),
        curve: Curves.linear,
      );
      await tester.pumpAndSettle();
      await nextPage;
      expect(pageController.page, 1);

      // A live CFI update changes the anchor prop, but does not represent a
      // navigation request and must not jump to the old measured page.
      await tester.pumpWidget(buildReader(anchor: laterAnchor));
      await tester.pumpAndSettle();
      expect(pageController.page, 1);

      // An explicit navigation increments restoreRevision; the target page is
      // re-measured from the new anchor and is expected to move forward.
      await tester.pumpWidget(
        buildReader(
          anchor: laterAnchor,
          textPoint: laterPoint,
          scrollFraction: 1,
          restoreRevision: 1,
        ),
      );
      await tester.pumpAndSettle();
      expect(pageController.page, greaterThan(1));
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      pageController.dispose();
      await archive.close();
    }
  });

  testWidgets(
      'restores a CFI inside a later inline text node on its measured page',
      (tester) async {
    final prefix = List.filled(100, '前段文字跨頁定位測試。').join();
    final targetText = '這是需要精確恢復的行內目標文字。';
    final bytes = _fixture(
      additionalParagraphMarkup:
          '<p>$prefix<em>前置行內文字</em><strong id="target-inline">$targetText</strong></p>',
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-inline-cfi-restore-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/inline-cfi-restore.epub',
      'fileName': 'inline-cfi-restore.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final pageController = PageController();
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);
      final targetElement = chapter.document.descendants
          .whereType<XmlElement>()
          .firstWhere(
            (element) => element.getAttribute('id') == 'target-inline',
          );
      final targetTextNode =
          targetElement.children.whereType<XmlText>().single;
      expect(targetTextNode.value, targetText);

      tester.view.physicalSize = const Size(320, 220);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: FrameEpubChapterView(
              chapter: chapter,
              resourceLoader: loader,
              paginated: true,
              pageController: pageController,
              initialTextNode: targetTextNode,
              initialTextOffset: 4,
              initialScrollFraction: 0,
              restoreRevision: 1,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(pageController.hasClients, isTrue);
      expect(
        pageController.page,
        greaterThan(0),
        reason: 'An inline CFI later in the chapter must not fall back to page zero.',
      );
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      pageController.dispose();
      await archive.close();
    }
  });

  testWidgets('uses RTL order for paginated two-page spreads', (tester) async {
    final paragraphs = List.generate(
      48,
      (index) =>
          '<p>RTL-MARKER-${index.toString().padLeft(2, '0')}：這段文字用來建立足夠多的閱讀頁面，確認右至左雙頁版面。</p>',
    ).join();
    final bytes = _fixture(additionalParagraphMarkup: paragraphs);
    final book = FrameBook.fromJson({
      'id': 'chapter-rtl-spread-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/rtl-spread.epub',
      'fileName': 'rtl-spread.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final pageController = PageController();
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(1024, 768);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            paginated: true,
            doublePageSpread: true,
            isRightToLeft: true,
            pageController: pageController,
            contentMaxWidth: 600,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final pageViewFinder = find.byType(PageView);
      expect(pageViewFinder, findsOneWidget);
      final pageView = tester.widget<PageView>(pageViewFinder);
      expect(pageView.reverse, isTrue);
      expect(pageController.hasClients, isTrue);
      expect(
        pageController.position.maxScrollExtent,
        greaterThan(0),
        reason: 'The fixture must contain more than one page spread.',
      );

      final rtlSpread = find.descendant(
        of: pageViewFinder,
        matching: find.byWidgetPredicate(
          (widget) => widget is Row && widget.textDirection == TextDirection.rtl,
        ),
      );
      expect(rtlSpread, findsOneWidget);
      final spreadRow = tester.widget<Row>(rtlSpread);
      expect(
        spreadRow.children.length,
        3,
        reason: 'An active two-page spread contains page, gutter and page.',
      );
      final firstPageRect = tester.getRect(
        find.byWidget(spreadRow.children.first),
      );
      final secondPageRect = tester.getRect(
        find.byWidget(spreadRow.children.last),
      );
      expect(
        firstPageRect.center.dx,
        greaterThan(secondPageRect.center.dx),
        reason: 'The earlier reading page must be placed on the right in RTL mode.',
      );
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      pageController.dispose();
      await archive.close();
    }
  });

  testWidgets(
      'preserves the current CFI when a late image changes paginated height',
      (tester) async {
    final prefix = List.filled(
      42,
      '圖片尚未完成解碼時，分頁位置也必須維持穩定。每段文字都用來增加前置頁面。',
    ).join();
    const targetText = '圖片解碼後仍須停留在這段表格文字。';
    const table = '''
      <table border="1" style="width:100%">
        <tbody>
          <tr>
            <td rowspan="2">
              <p>跨列儲存格上方文字</p>
              <img src="../Images/tall.png" alt="分頁插圖"
                width="60" style="display:block"/>
              <p id="image-page-target">$targetText</p>
            </td>
            <td><p>延遲圖片測試第一列</p></td>
          </tr>
          <tr>
            <td><p>延遲圖片測試第二列</p></td>
          </tr>
        </tbody>
      </table>
    ''';
    final bytes = _fixture(
      additionalIntroText: prefix,
      additionalTableMarkup: table,
      includeInlineImage: true,
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-paginated-late-image-restore-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/paginated-late-image.epub',
      'fileName': 'paginated-late-image.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final source = _GatedMemoryFileSource(bytes);
    final archive = await FrameZipArchive.open(
      source: source,
      book: book,
    );
    final pageController = PageController();
    final reportedPositions = <String>[];
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);
      final targetElement = chapter.document.descendants
          .whereType<XmlElement>()
          .firstWhere(
            (element) => element.getAttribute('id') == 'image-page-target',
          );
      final targetTextNode = targetElement.children.whereType<XmlText>().single;
      expect(targetTextNode.value, targetText);
      final targetCfi = FrameEpubCfi.create(
        book: epub,
        spineIndex: 0,
        textNode: targetTextNode,
        offset: 3,
      );
      expect(targetCfi, isNotNull);
      final targetPoint = FrameEpubCfi.resolve(
        book: epub,
        document: chapter.document,
        cfi: targetCfi!,
      );
      expect(targetPoint?.node, same(targetTextNode));

      Widget buildReader({
        required PageController controller,
        FrameEpubCfiLocation? restorePoint,
      }) =>
          MaterialApp(
            home: Scaffold(
              body: FrameEpubChapterView(
                chapter: chapter,
                resourceLoader: loader,
                paginated: true,
                pageController: controller,
                contentMaxWidth: 380,
                initialTextNode: restorePoint?.node is XmlText
                    ? restorePoint!.node as XmlText
                    : null,
                initialTextOffset:
                    restorePoint?.node is XmlText ? restorePoint!.offset : null,
                initialScrollFraction: restorePoint == null ? null : 0,
                restoreRevision: restorePoint == null ? 0 : 1,
                onReadingPosition: (cfi, _) => reportedPositions.add(cfi),
              ),
            ),
          );

      tester.view.physicalSize = const Size(420, 560);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      // Arm the gate only after the ZIP directory, OPF and chapter XHTML
      // have been read. The next source request is now the embedded image,
      // not metadata required to construct the chapter.
      source.holdNextRequest();
      await tester.pumpWidget(
        buildReader(
          controller: pageController,
          restorePoint: targetPoint,
        ),
      );
      for (var attempt = 0;
          attempt < 30 && !source.isRequestBlocked;
          attempt++) {
        await tester.pump(const Duration(milliseconds: 50));
      }
      expect(
        source.isRequestBlocked,
        isTrue,
        reason: 'The embedded image must issue a Range read while held.',
      );

      // Keep the image Range response blocked while the reader measures the
      // placeholder and restores the target CFI beyond the first page.
      for (var attempt = 0;
          attempt < 24 &&
              (!pageController.hasClients ||
                  pageController.page == null ||
                  !find.text(targetText).evaluate().isNotEmpty);
          attempt++) {
        await tester.pump(const Duration(milliseconds: 50));
      }
      expect(pageController.hasClients, isTrue);
      expect(
        pageController.page,
        greaterThan(0),
        reason: 'The target CFI must be restored beyond the first page.',
      );
      expect(find.text(targetText), findsOneWidget);
      expect(reportedPositions, isNotEmpty);
      final savedCfi = reportedPositions.last;
      final savedPoint = FrameEpubCfi.resolve(
        book: epub,
        document: chapter.document,
        cfi: savedCfi,
      );
      expect(savedPoint?.node, isA<XmlText>());

      // Preserve the Reader's actual first-visible text position, which may
      // precede the explicit initial CFI target within the same page.
      source.releaseBlockedRequest();
      final imageFinder = find.byWidgetPredicate(
        (widget) => widget is Image && widget.semanticLabel == '分頁插圖',
        skipOffstage: false,
      );
      for (var attempt = 0;
          attempt < 20 && imageFinder.evaluate().isEmpty;
          attempt++) {
        await tester.runAsync(() async {
          await Future<void>.delayed(const Duration(milliseconds: 40));
        });
        await tester.pump(const Duration(milliseconds: 40));
      }
      expect(imageFinder, findsOneWidget);
      final imageWidget = tester.widget<Image>(imageFinder);
      await tester.runAsync(() async {
        await precacheImage(
          imageWidget.image,
          tester.element(imageFinder),
        ).timeout(
          const Duration(seconds: 5),
          onTimeout: () => throw TimeoutException(
            'The embedded EPUB image did not decode within five seconds.',
          ),
        );
      });

      // The decoded-frame callback first reveals the intrinsic 140px image,
      // then invalidates pagination and temporarily replaces the lazy PageView
      // with an Offstage measurement surface. Record the real image height in
      // that phase; after PageView returns, an off-page image may be unmounted.
      final pageViewFinder = find.byType(PageView);
      var decodedImageHeightObserved = false;
      for (var attempt = 0;
          attempt < 40 &&
              (!decodedImageHeightObserved ||
                  pageViewFinder.evaluate().isEmpty);
          attempt++) {
        await tester.pump(const Duration(milliseconds: 50));
        if (imageFinder.evaluate().isNotEmpty &&
            (tester.getRect(imageFinder).height - 140).abs() < 1) {
          decodedImageHeightObserved = true;
        }
      }
      expect(
        decodedImageHeightObserved,
        isTrue,
        reason: 'The Offstage measurement must observe the decoded 140px image.',
      );
      expect(pageViewFinder, findsOneWidget);
      await tester.pump(const Duration(milliseconds: 50));
      await tester.pump(const Duration(milliseconds: 50));
      final restoredPage = pageController.page!.round();
      expect(
        restoredPage,
        greaterThan(0),
        reason: 'Late image remeasurement must not return to page zero.',
      );
      final referenceController = PageController();
      await tester.pumpWidget(
        buildReader(
          controller: referenceController,
          restorePoint: savedPoint,
        ),
      );
      for (var attempt = 0;
          attempt < 12 &&
              (!referenceController.hasClients ||
                  referenceController.page == null);
          attempt++) {
        await tester.pump(const Duration(milliseconds: 50));
      }
      // Allow the post-frame CFI restore callback and its follow-up frame to
      // apply without relying on pumpAndSettle for any ongoing animations.
      await tester.pump(const Duration(milliseconds: 50));
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.byType(PageView), findsOneWidget);
      expect(
        referenceController.page!.round(),
        restoredPage,
        reason: 'A fresh restore from the same CFI must land on the same page.',
      );
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(const SizedBox.shrink());
      referenceController.dispose();
      loader.dispose();
    } finally {
      source.releaseBlockedRequest();
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      pageController.dispose();
      await archive.close();
    }
  });

  testWidgets('restores the current CFI when the viewport grows taller',
      (tester) async {
    final longText = List.filled(
      360,
      '視窗尺寸變更後，閱讀器必須保留目前文字節點與 UTF-16 位移，再依照新頁高重新分頁。',
    ).join();
    final bytes = _fixture(additionalParagraphMarkup: '<p>$longText</p>');
    final book = FrameBook.fromJson({
      'id': 'chapter-pagination-height-growth-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/height-growth.epub',
      'fileName': 'height-growth.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final pageController = PageController();
    final reportedPositions = <String>[];
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      Widget buildReader({
        required PageController controller,
        FrameEpubCfiLocation? restorePoint,
      }) =>
          MaterialApp(
            home: Scaffold(
              body: FrameEpubChapterView(
                chapter: chapter,
                resourceLoader: loader,
                paginated: true,
                pageController: controller,
                initialTextNode: restorePoint?.node is XmlText
                    ? restorePoint!.node as XmlText
                    : null,
                initialTextOffset:
                    restorePoint?.node is XmlText ? restorePoint!.offset : null,
                initialScrollFraction: restorePoint == null ? null : 0,
                restoreRevision: restorePoint == null ? 0 : 1,
                onReadingPosition: (cfi, _) => reportedPositions.add(cfi),
              ),
            ),
          );

      tester.view.physicalSize = const Size(420, 260);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      await tester.pumpWidget(buildReader(controller: pageController));
      await tester.pumpAndSettle();
      expect(pageController.hasClients, isTrue);
      expect(pageController.position.maxScrollExtent, greaterThan(0));

      pageController.jumpToPage(4);
      await tester.pumpAndSettle();
      expect(reportedPositions, isNotEmpty);
      final savedCfi = reportedPositions.last;
      final savedPoint = FrameEpubCfi.resolve(
        book: epub,
        document: chapter.document,
        cfi: savedCfi,
      );
      expect(savedPoint?.node, isA<XmlText>());

      tester.view.physicalSize = const Size(420, 420);
      await tester.pumpAndSettle();

      expect(find.byType(PageView), findsOneWidget);
      expect(tester.takeException(), isNull);
      final restoredPage = pageController.page!.round();

      // A fresh reader given the same CFI is the reference for where that
      // exact text node and offset belongs under the enlarged viewport.
      final referenceController = PageController();
      await tester.pumpWidget(
        buildReader(
          controller: referenceController,
          restorePoint: savedPoint,
        ),
      );
      await tester.pumpAndSettle();
      expect(referenceController.page!.round(), restoredPage);
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(const SizedBox.shrink());
      referenceController.dispose();
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      pageController.dispose();
      await archive.close();
    }
  });

  testWidgets('restores the current CFI after font size and line height change',
      (tester) async {
    final longText = List.filled(
      420,
      '字級與行距調整會改變每頁能容納的文字量，但不能讓正在閱讀的位置倒退到章節開頭。',
    ).join();
    final bytes = _fixture(additionalParagraphMarkup: '<p>$longText</p>');
    final book = FrameBook.fromJson({
      'id': 'chapter-pagination-typography-restore-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/typography-restore.epub',
      'fileName': 'typography-restore.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final pageController = PageController();
    final reportedPositions = <String>[];
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      Widget buildReader({
        required PageController controller,
        required double fontSize,
        required double lineHeight,
        FrameEpubCfiLocation? restorePoint,
      }) =>
          MaterialApp(
            home: Scaffold(
              body: FrameEpubChapterView(
                chapter: chapter,
                resourceLoader: loader,
                paginated: true,
                pageController: controller,
                fontSize: fontSize,
                lineHeight: lineHeight,
                initialTextNode: restorePoint?.node is XmlText
                    ? restorePoint!.node as XmlText
                    : null,
                initialTextOffset:
                    restorePoint?.node is XmlText ? restorePoint!.offset : null,
                initialScrollFraction: restorePoint == null ? null : 0,
                restoreRevision: restorePoint == null ? 0 : 1,
                onReadingPosition: (cfi, _) => reportedPositions.add(cfi),
              ),
            ),
          );

      tester.view.physicalSize = const Size(420, 320);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      await tester.pumpWidget(
        buildReader(
          controller: pageController,
          fontSize: 16,
          lineHeight: 1.65,
        ),
      );
      await tester.pumpAndSettle();
      expect(pageController.hasClients, isTrue);
      expect(pageController.position.maxScrollExtent, greaterThan(0));

      pageController.jumpToPage(5);
      await tester.pumpAndSettle();
      expect(reportedPositions, isNotEmpty);
      final savedCfi = reportedPositions.last;
      final savedPoint = FrameEpubCfi.resolve(
        book: epub,
        document: chapter.document,
        cfi: savedCfi,
      );
      expect(savedPoint?.node, isA<XmlText>());

      await tester.pumpWidget(
        buildReader(
          controller: pageController,
          fontSize: 26,
          lineHeight: 1.95,
        ),
      );
      await tester.pumpAndSettle();

      expect(find.byType(PageView), findsOneWidget);
      expect(tester.takeException(), isNull);
      final restoredPage = pageController.page!.round();

      // Verify the live reader lands on the same page as a fresh CFI restore
      // measured with the new typography, not merely on any non-zero page.
      final referenceController = PageController();
      await tester.pumpWidget(
        buildReader(
          controller: referenceController,
          fontSize: 26,
          lineHeight: 1.95,
          restorePoint: savedPoint,
        ),
      );
      await tester.pumpAndSettle();
      expect(referenceController.page!.round(), restoredPage);
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(const SizedBox.shrink());
      referenceController.dispose();
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      pageController.dispose();
      await archive.close();
    }
  });

  testWidgets(
      're-measures page width when a two-page spread collapses to one page',
      (tester) async {
    final longText = List.filled(
      180,
      '切換雙頁與單頁版面時，正文應重新依照目前頁寬分頁，不能沿用舊欄寬。',
    ).join();
    final bytes = _fixture(additionalParagraphMarkup: '<p>$longText</p>');
    final book = FrameBook.fromJson({
      'id': 'chapter-spread-collapse-pagination-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/spread-collapse.epub',
      'fileName': 'spread-collapse.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final pageController = PageController();
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(820, 420);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: FrameEpubChapterView(
              chapter: chapter,
              resourceLoader: loader,
              paginated: true,
              doublePageSpread: true,
              pageController: pageController,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(pageController.hasClients, isTrue);
      final spreadTextWidth = tester.getSize(
        find.byType(SelectableText).first,
      ).width;
      expect(spreadTextWidth, lessThan(400));

      // 759px falls below the renderer's 760px two-page threshold.
      // The single-page text column must be measured at the wider page size.
      tester.view.physicalSize = const Size(759, 420);
      await tester.pumpAndSettle();

      final singlePageTextWidth = tester.getSize(
        find.byType(SelectableText).first,
      ).width;
      expect(
        singlePageTextWidth,
        greaterThan(500),
        reason: 'Single-page layout must not retain the narrower spread width.',
      );
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      pageController.dispose();
      await archive.close();
    }
  });

  testWidgets('long paragraphs are split into separate paginated text fragments', (tester) async {
    final longText = List.filled(
      900,
      '這是一段用來測試長篇 EPUB 文字自動分頁的內容，粗體、註記與原始文字位置都必須保持正確。',
    ).join();
    final bytes = _fixture(additionalIntroText: longText);
    final book = FrameBook.fromJson({
      'id': 'chapter-long-pagination-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/long-pagination.epub',
      'fileName': 'long-pagination.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final pageController = PageController();
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(320, 220);
      tester.view.devicePixelRatio = 1;
      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            paginated: true,
            pageController: pageController,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      expect(find.byType(PageView), findsOneWidget);
      expect(pageController.hasClients, isTrue);
      final pageCount =
          (pageController.position.maxScrollExtent /
                  pageController.position.viewportDimension)
              .round() +
          1;
      expect(pageCount, greaterThan(5));

      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      pageController.dispose();
      await archive.close();
    }
  });

  testWidgets(
      'paginates a long first-line-indented EPUB paragraph without losing text',
      (tester) async {
    final longText = List.filled(
      260,
      '首行縮排不應阻止長章節文字按頁高切割，也不能遺失或重複任何文字。',
    ).join();
    final bytes = _fixture(
      additionalParagraphMarkup:
          '<p style="text-indent: 2em">$longText</p>',
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-indented-long-paragraph-pagination-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/indented-long-paragraph.epub',
      'fileName': 'indented-long-paragraph.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    final pageController = PageController();
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      tester.view.physicalSize = const Size(420, 280);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
            paginated: true,
            pageController: pageController,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      expect(pageController.hasClients, isTrue);
      expect(
        pageController.position.maxScrollExtent,
        greaterThan(0),
        reason: 'A long paragraph with text-indent must span reader pages.',
      );

      final pageCount =
          (pageController.position.maxScrollExtent /
                  pageController.position.viewportDimension)
              .round() +
          1;
      expect(pageCount, greaterThan(1));
      final pageViewRect = tester.getRect(find.byType(PageView));
      final pageText = <String>[];
      for (var pageIndex = 0; pageIndex < pageCount; pageIndex++) {
        pageController.jumpToPage(pageIndex);
        await tester.pumpAndSettle();

        final visiblePieces = <String>[];
        for (final element in find.byType(SelectableText).evaluate()) {
          final selectable = element.widget as SelectableText;
          if (!tester.getRect(find.byWidget(selectable)).overlaps(pageViewRect)) {
            continue;
          }
          visiblePieces.add(
            selectable.textSpan?.toPlainText(
                  includeSemanticsLabels: false,
                  includePlaceholders: true,
                ) ??
                selectable.data ??
                '',
          );
        }
        pageText.add(visiblePieces.join());
      }

      final displayedText =
          pageText.join().replaceAll('\uFFFC', '');
      expect(displayedText, contains(longText));
      expect(displayedText.split(longText).length - 1, 1);
      expect(tester.takeException(), isNull);

      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
      pageController.dispose();
      await archive.close();
    }
  });


  testWidgets('renders inline and archive SVG resources without external fetches',
      (tester) async {
    const inlineSvg = '''
      <svg width="120" height="60" viewBox="0 0 120 60"
          onload="javascript:alert(1)">
        <title>Inline diagram</title>
        <rect x="2" y="2" width="116" height="56" rx="6" fill="#7654B9"/>
        <circle cx="60" cy="30" r="12" fill="#FFFFFF"/>
        <image href="https://example.invalid/remote.png" width="1" height="1"/>
        <script>window.location = 'https://example.invalid/';</script>
      </svg>
    ''';
    final bytes = _fixture(
      additionalSvgMarkup: inlineSvg,
      includeExternalSvg: true,
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-svg-render-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/svg.epub',
      'fileName': 'svg.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      expect(
        loader.resource('OPS/Images/diagram.svg')?.kind,
        FrameEpubResourceKind.svg,
      );
      expect(
        loader.resource('OPS/Images/diagram.svg')?.size,
        lessThanOrEqualTo(loader.maxSvgBytes),
      );

      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: SizedBox.expand(
            child: FrameEpubChapterView(
              chapter: chapter,
              resourceLoader: loader,
              contentMaxWidth: 480,
            ),
          ),
        ),
      ));
      await tester.pumpAndSettle();

      expect(find.byType(SvgPicture), findsNWidgets(2));
      expect(find.text('SVG 圖形暫未支援'), findsNothing);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      await archive.close();
    }
  });



  testWidgets('paints internal CSS background images using source paths and fit rules',
      (tester) async {
    final bytes = _fixture(
      includeBackgroundImage: true,
      additionalHeadMarkup:
          '<link rel="stylesheet" href="../Styles/background.css"/>',
      additionalStylesheetContent: '''
        .background-test {
          background-image: url("../Images/background.png");
          background-color: #123456;
          background-repeat: no-repeat;
          background-position: right bottom;
          background-size: cover;
          padding: 12px;
        }
      ''',
      additionalParagraphMarkup:
          '<div class="background-test">背景圖片測試</div>',
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-css-background-image-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/css-background.epub',
      'fileName': 'css-background.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: SizedBox.expand(
            child: FrameEpubChapterView(
              chapter: chapter,
              resourceLoader: loader,
            ),
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final backgroundBoxes = tester.widgetList<DecoratedBox>(
        find.byWidgetPredicate(
          (candidate) =>
              candidate is DecoratedBox &&
              candidate.decoration is BoxDecoration &&
              (candidate.decoration as BoxDecoration).image != null,
        ),
      );
      expect(backgroundBoxes, isNotEmpty);
      final decoration = backgroundBoxes
          .map((box) => box.decoration)
          .whereType<BoxDecoration>()
          .firstWhere((box) => box.color == const Color(0xFF123456));
      expect(decoration.image?.fit, BoxFit.cover);
      expect(decoration.image?.repeat, ImageRepeat.noRepeat);
      expect(decoration.image?.alignment, Alignment.bottomRight);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      await archive.close();
    }
  });


  testWidgets('applies EPUB image object-fit, object-position and size limits',
      (tester) async {
    final bytes = _fixture(
      includeInlineImage: true,
      additionalParagraphMarkup: '''
        <p>
          <img
            src="../Images/tall.png"
            alt="Object fit probe"
            style="
              width: 240px;
              height: 160px;
              max-width: 180px;
              max-height: 120px;
              object-fit: cover;
              object-position: right bottom;
            "
          />
        </p>
      ''',
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-object-fit-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/object-fit.epub',
      'fileName': 'object-fit.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: SizedBox.expand(
            child: FrameEpubChapterView(
              chapter: chapter,
              resourceLoader: loader,
            ),
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final image = tester.widget<Image>(find.byType(Image).first);
      expect(image.fit, BoxFit.cover);
      expect(image.alignment, Alignment.bottomRight);
      expect(tester.getSize(find.byType(Image).first).width, lessThanOrEqualTo(180));
      expect(tester.getSize(find.byType(Image).first).height, lessThanOrEqualTo(120));
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
      loader.dispose();
    } finally {
      await archive.close();
    }
  });


  testWidgets('honors CSS vertical-align for inline EPUB images',
      (tester) async {
    final bytes = _fixture(
      includeInlineImage: true,
      includeSecondaryInlineImage: true,
      additionalParagraphMarkup: '''
        <p>行內對齊測試：
          <img src="../Images/tall.png" alt="below baseline"
            style="width: 12px; height: 12px; vertical-align: text-bottom"/>
          <img src="../Images/small.png" alt="above baseline"
            style="width: 12px; height: 12px; vertical-align: super"/>
        </p>
      ''',
    );
    final book = FrameBook.fromJson({
      'id': 'chapter-inline-vertical-align-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/inline-vertical-align.epub',
      'fileName': 'inline-vertical-align.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    FrameEpubResourceLoader? loader;
    try {
      final epub = await const FrameEpubParser().parse(archive);
      loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      final paragraph = tester.widget<SelectableText>(
        find.byWidgetPredicate(
          (candidate) =>
              candidate is SelectableText &&
              (candidate.textSpan?.toPlainText().contains('行內對齊測試') ??
                  false),
        ),
      );
      final placeholders = <WidgetSpan>[];
      void collect(InlineSpan span) {
        if (span is TextSpan) {
          for (final child in span.children ?? const <InlineSpan>[]) {
            collect(child);
          }
        } else if (span is WidgetSpan) {
          placeholders.add(span);
        }
      }

      collect(paragraph.textSpan!);
      expect(placeholders, hasLength(2));
      expect(
        placeholders.map((span) => span.alignment),
        containsAll([
          PlaceholderAlignment.belowBaseline,
          PlaceholderAlignment.aboveBaseline,
        ]),
      );
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      loader?.dispose();
      await archive.close();
    }
  });

  testWidgets('renders MathML formulas inside an EPUB chapter', (tester) async {
    const markup = '''
      <p>方程式：
        <math xmlns="http://www.w3.org/1998/Math/MathML">
          <mrow>
            <msup><mi>x</mi><mn>2</mn></msup>
            <mo>+</mo>
            <mfrac><mn>1</mn><mn>2</mn></mfrac>
            <mo>=</mo>
            <msqrt><mn>9</mn></msqrt>
          </mrow>
        </math>
      </p>
    ''';
    final bytes = _fixture(additionalParagraphMarkup: markup);
    final book = FrameBook.fromJson({
      'id': 'chapter-mathml-render-test',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/mathml.epub',
      'fileName': 'mathml.epub',
      'format': 'EPUB',
      'shelf': 'books',
      'size': bytes.length,
    });
    final archive = await FrameZipArchive.open(
      source: _MemoryFileSource(bytes),
      book: book,
    );
    try {
      final epub = await const FrameEpubParser().parse(archive);
      final loader = FrameEpubResourceLoader(archive: archive, book: epub);
      final chapter = await loader.loadChapter(epub.spine.single);

      await tester.pumpWidget(MaterialApp(
        home: Scaffold(
          body: FrameEpubChapterView(
            chapter: chapter,
            resourceLoader: loader,
          ),
        ),
      ));
      await tester.pumpAndSettle();

      expect(find.byType(FrameEpubMathMl), findsOneWidget);
      for (final token in ['x', '2', '+', '1', '2', '=', '√', '9']) {
        expect(find.text(token), findsWidgets, reason: 'Missing token: $token');
      }
      expect(find.text('數學公式暫未支援'), findsNothing);
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    } finally {
      await archive.close();
    }
  });


}
