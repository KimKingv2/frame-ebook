import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:frame_ebook/core/frame_api_client.dart';
import 'package:frame_ebook/library/frame_book.dart';
import 'package:frame_ebook/library/frame_reader_repository.dart';
import 'package:frame_ebook/reader/frame_epub_cfi.dart';
import 'package:frame_ebook/reader/frame_epub_reader_preview_screen.dart';
import 'package:frame_ebook/reader/frame_epub_reader_session.dart';
import 'package:frame_ebook/transport/frame_file_source.dart';
import 'package:material_ui/material_ui.dart';
import 'package:xml/xml.dart';

class _ZipItem {
  const _ZipItem(this.name, this.bytes);

  final String name;
  final List<int> bytes;
}

class _MemoryEpubSource implements FrameFileSource {
  _MemoryEpubSource(this.bytes);

  final Uint8List bytes;

  @override
  Future<FrameFileResponse> open(FrameFileRequest request) async {
    final range = request.range;
    if (range == null) {
      throw StateError('The EPUB fixture must be opened through byte ranges.');
    }

    final start = range.suffixLength == null
        ? range.start!
        : bytes.length - range.suffixLength!;
    final requestedEnd = range.end ?? bytes.length - 1;
    final end = requestedEnd < bytes.length ? requestedEnd : bytes.length - 1;
    if (start < 0 || end < start || end >= bytes.length) {
      throw RangeError('Invalid EPUB fixture range: $start-$end.');
    }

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

class _FakeReaderApi implements FrameApiClient {
  _FakeReaderApi({Map<String, dynamic>? initialState})
      : state = Map<String, dynamic>.from(initialState ?? const {});

  Map<String, dynamic> state;
  final List<Map<String, dynamic>> stateWrites = [];

  @override
  Future<Map<String, dynamic>> getJson(String path) async {
    switch (Uri.parse(path).path) {
      case '/api/reading/state':
        return {'state': Map<String, dynamic>.from(state)};
      case '/api/reading/annotations':
        return {'annotations': <dynamic>[]};
      default:
        throw StateError('Unexpected GET $path');
    }
  }

  @override
  Future<Map<String, dynamic>> postJson(
    String path,
    Map<String, dynamic> body,
  ) async {
    if (Uri.parse(path).path != '/api/reading/state') {
      throw StateError('Unexpected POST $path');
    }

    final patch = Map<String, dynamic>.from(body['state'] as Map);
    stateWrites.add(patch);
    final next = Map<String, dynamic>.from(state)..addAll(patch);
    final progressPatch = patch['progress'];
    if (progressPatch is Map) {
      next['progress'] = {
        if (state['progress'] is Map)
          ...Map<String, dynamic>.from(state['progress'] as Map),
        ...Map<String, dynamic>.from(progressPatch),
      };
    }
    final appearancePatch = patch['appearance'];
    if (appearancePatch is Map) {
      next['appearance'] = {
        if (state['appearance'] is Map)
          ...Map<String, dynamic>.from(state['appearance'] as Map),
        ...Map<String, dynamic>.from(appearancePatch),
      };
    }
    state = next;
    return {'state': Map<String, dynamic>.from(state)};
  }

  @override
  Future<Map<String, dynamic>> postBytes(
    String path,
    Uint8List body, {
    required String contentType,
    Map<String, String> headers = const {},
  }) async =>
      {'ok': true};

  @override
  Future<Map<String, dynamic>> deleteJson(
    String path,
    Map<String, dynamic> body,
  ) async =>
      {'ok': true};

  @override
  Future<Uint8List> getBytes(String path) async => Uint8List(0);

  @override
  void close() {}
}

FrameBook _book(int size) => FrameBook.fromJson({
      'id': 'reader-footnote-screen-e2e',
      'provider': 'vps',
      'library': 'books',
      'rootPath': '/Books',
      'path': '/Books/footnote-e2e.epub',
      'fileName': 'footnote-e2e.epub',
      'title': 'Footnote E2E',
      'author': 'FRAME',
      'format': 'EPUB',
      'shelf': 'books',
      'size': size,
    });

Uint8List _epubFixture() {
  const container = '''
<container>
  <rootfiles>
    <rootfile full-path="OPS/book.opf"
      media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
''';
  const package = '''
<package xmlns="http://www.idpf.org/2007/opf"
         xmlns:dc="http://purl.org/dc/elements/1.1/"
         version="3.0" unique-identifier="uid">
  <metadata>
    <dc:identifier id="uid">urn:uuid:reader-footnote-screen-e2e</dc:identifier>
    <dc:title>Footnote E2E</dc:title>
    <dc:language>zh-TW</dc:language>
  </metadata>
  <manifest>
    <item id="chapter" href="Text/chapter.xhtml"
      media-type="application/xhtml+xml"/>
  </manifest>
  <spine><itemref idref="chapter"/></spine>
</package>
''';
  const chapter = '''
<html xmlns="http://www.w3.org/1999/xhtml"
      xmlns:epub="http://www.idpf.org/2007/ops">
  <head><title>註腳端到端測試</title></head>
  <body>
    <h1>真實 EPUB 註腳流程</h1>
    <p id="reading-anchor">這是目前閱讀位置。請點擊正文註腳標記
      <a id="footnote-reference" epub:type="noteref" href="#footnote-1">[1]</a>，
      註腳彈出後仍要留在本段。這段文字用來確認閱讀位置沒有被改動。</p>
    <aside id="footnote-1" epub:type="footnote">
      <p>真實 EPUB 註腳內文，包含 <strong>安全保留的粗體文字</strong>。</p>
      <a role="doc-backlink" href="#footnote-reference">返回正文</a>
    </aside>
    <p>註腳之後仍然是正文內容。</p>
  </body>
</html>
''';

  return _buildZip([
    _ZipItem('mimetype', utf8.encode('application/epub+zip')),
    _ZipItem('META-INF/container.xml', utf8.encode(container)),
    _ZipItem('OPS/book.opf', utf8.encode(package)),
    _ZipItem('OPS/Text/chapter.xhtml', utf8.encode(chapter)),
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

Future<String> _createInitialCfi(Uint8List bytes, FrameBook book) async {
  final seedSession = FrameEpubReaderSession(
    book: book,
    fileSource: _MemoryEpubSource(bytes),
    repository: FrameReaderRepository(_FakeReaderApi()),
    chapterPreloadDelay: Duration.zero,
  );

  await seedSession.open();
  try {
    final chapter = seedSession.currentChapter!;
    final paragraph = chapter.document.descendants
        .whereType<XmlElement>()
        .firstWhere((element) => element.getAttribute('id') == 'reading-anchor');
    final textNode = paragraph.descendants.whereType<XmlText>().first;
    final cfi = FrameEpubCfi.create(
      book: seedSession.epub!,
      spineIndex: seedSession.currentSpineIndex!,
      textNode: textNode,
      offset: 0,
    );
    if (cfi == null) throw StateError('Could not create fixture reading CFI.');
    return cfi;
  } finally {
    await seedSession.close();
    seedSession.dispose();
  }
}

Future<void> _tapInlineLink(
  WidgetTester tester, {
  required String paragraphContains,
  required String linkText,
}) async {
  final paragraphFinder = find.byWidgetPredicate(
    (candidate) =>
        candidate is SelectableText &&
        (candidate.textSpan?.toPlainText().contains(paragraphContains) ??
            false),
  );
  final rendered = tester
      .widgetList<SelectableText>(find.byType(SelectableText))
      .map((item) => item.textSpan?.toPlainText() ?? '')
      .join('\n---\n');
  expect(
    paragraphFinder,
    findsOneWidget,
    reason: 'Could not find paragraph "$paragraphContains" before tapping "$linkText". Selectable text: $rendered',
  );

  final selectable = tester.widget<SelectableText>(paragraphFinder);
  final displayedText = selectable.textSpan!.toPlainText();
  final linkOffset = displayedText.indexOf(linkText);
  expect(linkOffset, greaterThanOrEqualTo(0));

  final editableFinder = find.descendant(
    of: paragraphFinder,
    matching: find.byType(EditableText),
  );
  final editable = tester.state<EditableTextState>(editableFinder);
  final caret = editable.renderEditable.getLocalRectForCaret(
    TextPosition(offset: linkOffset + linkText.length ~/ 2),
  );
  await tester.tapAt(editable.renderEditable.localToGlobal(caret.center));
}

Finder _selectableContaining(String value) => find.byWidgetPredicate(
      (candidate) =>
          candidate is SelectableText &&
          (candidate.textSpan?.toPlainText().contains(value) ?? false),
    );

void main() {
  testWidgets(
    'opens a real EPUB footnote popover and preserves the current reading CFI',
    (tester) async {
      tester.view.physicalSize = const Size(900, 900);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final bytes = _epubFixture();
      final book = _book(bytes.length);
      final initialCfi = await _createInitialCfi(bytes, book);
      final api = _FakeReaderApi(
        initialState: {
          'progress': {
            'percent': 0,
            'label': '註腳端到端測試',
            'index': 0,
            'cfi': initialCfi,
          },
          'appearance': {
            'readingMode': 'scrolled',
          },
        },
      );

      await tester.pumpWidget(
        MaterialApp(
          home: FrameEpubReaderPreviewScreen(
            book: book,
            fileSource: _MemoryEpubSource(bytes),
            repository: FrameReaderRepository(api),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('Footnote E2E'), findsOneWidget);
      final initialSelectableText = tester
          .widgetList<SelectableText>(find.byType(SelectableText))
          .map((item) => item.textSpan?.toPlainText() ?? '')
          .join('\n---\n');
      expect(
        initialSelectableText,
        contains('這是目前閱讀位置'),
        reason: 'The real EPUB paragraph was not rendered. Selectable text: $initialSelectableText',
      );
      expect(
        initialSelectableText,
        contains('[1]'),
        reason: 'The EPUB noteref was not rendered. Selectable text: $initialSelectableText',
      );

      // Let the reader finish its initial position restoration and any
      // debounced position save before measuring the no-navigation invariant.
      await tester.pump(const Duration(milliseconds: 1600));
      await tester.pumpAndSettle();
      final progressBefore =
          Map<String, dynamic>.from(api.state['progress'] as Map);
      final cfiBefore = progressBefore['cfi']?.toString() ?? '';
      final writesBeforeFootnote = api.stateWrites.length;
      expect(cfiBefore, isNotEmpty);

      await _tapInlineLink(
        tester,
        paragraphContains: '這是目前閱讀位置',
        linkText: '[1]',
      );
      await tester.pumpAndSettle();

      expect(
        find.byKey(const ValueKey('reader-footnote-overlay')),
        findsOneWidget,
      );
      expect(
        _selectableContaining('真實 EPUB 註腳內文'),
        findsOneWidget,
      );
      expect(_selectableContaining('安全保留的粗體文字'), findsOneWidget);

      await tester.tap(
        find.byKey(const ValueKey('reader-footnote-close-button')),
      );
      await tester.pumpAndSettle();

      expect(
        find.byKey(const ValueKey('reader-footnote-overlay')),
        findsNothing,
      );
      expect(_selectableContaining('這是目前閱讀位置'), findsOneWidget);
      expect(_selectableContaining('[1]'), findsOneWidget);

      await tester.pump(const Duration(milliseconds: 1600));
      await tester.pumpAndSettle();
      final progressAfter =
          Map<String, dynamic>.from(api.state['progress'] as Map);
      expect(
        progressAfter['cfi'],
        cfiBefore,
        reason: 'Opening and dismissing a footnote must not navigate the EPUB.',
      );
      expect(
        api.stateWrites.length,
        writesBeforeFootnote,
        reason: 'The footnote interaction must not trigger a new reading-state write.',
      );
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
