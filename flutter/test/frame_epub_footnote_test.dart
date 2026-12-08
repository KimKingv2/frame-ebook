import 'package:flutter_test/flutter_test.dart';
import 'package:frame_ebook/reader/frame_epub_footnote.dart';
import 'package:xml/xml.dart';

XmlElement _element(String source) => XmlDocument.parse(source).rootElement;

XmlElement _firstElement(String source, String localName) =>
    _element(source).descendants.whereType<XmlElement>().firstWhere(
          (element) => element.name.local == localName,
        );

String _flattenNodes(List<FrameEpubFootnoteNode> nodes) => nodes
    .map((node) => node.isText ? (node.text ?? '') : _flattenNodes(node.children))
    .join();

Iterable<FrameEpubFootnoteNode> _allNodes(
  List<FrameEpubFootnoteNode> nodes,
) sync* {
  for (final node in nodes) {
    yield node;
    yield* _allNodes(node.children);
  }
}

void main() {
  group('FrameEpubFootnoteResolver', () {
    test('recognizes EPUB and DPUB noteref semantic markers', () {
      expect(
        FrameEpubFootnoteResolver.isFootnoteReference(_element(
          '<a xmlns:epub="http://www.idpf.org/2007/ops" '
          'epub:type="noteref" href="#note">1</a>',
        )),
        isTrue,
      );
      expect(
        FrameEpubFootnoteResolver.isFootnoteReference(
          _element('<a role="doc-noteref" href="#note">1</a>'),
        ),
        isTrue,
      );
      expect(
        FrameEpubFootnoteResolver.isFootnoteReference(
          _element('<a class="reference footnote-ref" href="#note">1</a>'),
        ),
        isTrue,
      );
      expect(
        FrameEpubFootnoteResolver.isFootnoteReference(
          _element('<a href="chapter-two.xhtml#section">下一章</a>'),
        ),
        isFalse,
      );
    });

    test('recognizes legacy rel, class and superscript references', () {
      expect(
        FrameEpubFootnoteResolver.isFootnoteReference(
          _element('<a rel="footnote" href="#note">1</a>'),
        ),
        isTrue,
      );
      expect(
        FrameEpubFootnoteResolver.isFootnoteReference(
          _element('<a rel="endnote" href="notes.xhtml#note">1</a>'),
        ),
        isTrue,
      );
      expect(
        FrameEpubFootnoteResolver.isFootnoteReference(
          _element('<a class="legacy_footnote_ref" href="#note">1</a>'),
        ),
        isTrue,
      );
      expect(
        FrameEpubFootnoteResolver.isFootnoteReference(
          _element('<a class="endnote ref" href="#note">1</a>'),
        ),
        isTrue,
      );
      expect(
        FrameEpubFootnoteResolver.isFootnoteReference(
          _firstElement('<p><sup><a href="#note">1</a></sup></p>', 'a'),
        ),
        isTrue,
      );
      expect(
        FrameEpubFootnoteResolver.isFootnoteReference(
          _element('<a href="#ordinary">一般章內連結</a>'),
        ),
        isFalse,
      );
    });

    test('recognizes footnote and endnote targets across semantic attributes',
        () {
      expect(
        FrameEpubFootnoteResolver.isFootnoteTarget(
          _element(
            '<aside xmlns:epub="http://www.idpf.org/2007/ops" '
            'epub:type="footnote">註腳</aside>',
          ),
        ),
        isTrue,
      );
      expect(
        FrameEpubFootnoteResolver.isFootnoteTarget(
          _element('<aside role="doc-endnote">尾註</aside>'),
        ),
        isTrue,
      );
      expect(
        FrameEpubFootnoteResolver.isFootnoteTarget(
          _element('<div class="endnotes">尾註</div>'),
        ),
        isTrue,
      );
      expect(
        FrameEpubFootnoteResolver.isFootnoteTarget(
          _element('<aside class="ordinary-note">一般說明</aside>'),
        ),
        isFalse,
      );
    });

    test('recognizes legacy target classes, ids and rearnotes', () {
      expect(
        FrameEpubFootnoteResolver.isFootnoteTarget(
          _element('<div class="legacy_footnote_body">註腳</div>'),
        ),
        isTrue,
      );
      expect(
        FrameEpubFootnoteResolver.isFootnoteTarget(
          _element('<div id="_ftn3">註腳</div>'),
        ),
        isTrue,
      );
      expect(
        FrameEpubFootnoteResolver.isFootnoteTarget(
          _element('<div id="fn-12">註腳</div>'),
        ),
        isTrue,
      );
      expect(
        FrameEpubFootnoteResolver.isFootnoteTarget(
          _element('<div id="endnote-4">尾註</div>'),
        ),
        isTrue,
      );
      expect(
        FrameEpubFootnoteResolver.isFootnoteTarget(
          _element(
            '<aside xmlns:epub="http://www.idpf.org/2007/ops" '
            'epub:type="rearnote">補充註記</aside>',
          ),
        ),
        isTrue,
      );

      final note = FrameEpubFootnoteResolver.fromTarget(
        anchor: _element('<a href="#endnote-4">4</a>'),
        target: _element('<div id="endnote-4"><p>舊式尾註內容</p></div>'),
      );
      expect(note?.title, '尾註');
      expect(note?.content, '舊式尾註內容');
    });

    test('extracts readable block text and excludes scripts and backlinks', () {
      final anchor = _element('<a role="doc-noteref" href="#note">1</a>');
      final target = _element('''
        <aside epub:type="footnote"
               xmlns:epub="http://www.idpf.org/2007/ops">
          <p>第一段文字。</p>
          <p>第二段 <em>重要</em> 文字。</p>
          <p>
            <a role="doc-backlink" href="#reference">返回正文</a>
            <script>shouldNotAppear()</script>
            <style>.hidden { display: none; }</style>
            <span>保留內容</span>
          </p>
        </aside>
      ''');

      final note = FrameEpubFootnoteResolver.fromTarget(
        anchor: anchor,
        target: target,
      );

      expect(note, isNotNull);
      expect(note!.title, '註腳');
      expect(
        note.content,
        '第一段文字。\n第二段 重要 文字。\n保留內容',
      );
      expect(note.content, isNot(contains('返回正文')));
      expect(note.content, isNot(contains('shouldNotAppear')));
      expect(note.content, isNot(contains('display: none')));
    });

    test('preserves a safe XHTML formatting tree without source attributes', () {
      final anchor = _element('<a role="doc-noteref" href="#note">1</a>');
      final target = _element('''
        <aside epub:type="footnote"
               xmlns:epub="http://www.idpf.org/2007/ops"
               onclick="runUnexpectedCode()">
          <p>一般文字 <strong>粗體</strong> <em>斜體</em> <u>底線</u></p>
          <ol>
            <li>第一項</li>
            <li><code>第二項</code></li>
          </ol>
          <blockquote>引用文字</blockquote>
          <a href="javascript:alert(1)">只保留連結文字</a>
          <a role="doc-backlink" href="#reference">返回正文</a>
          <script>shouldNeverAppear()</script>
          <style>.hidden { display: none; }</style>
        </aside>
      ''');

      final note = FrameEpubFootnoteResolver.fromTarget(
        anchor: anchor,
        target: target,
      );

      expect(note, isNotNull);
      final nodes = _allNodes(note!.nodes).toList();
      final tags = nodes.map((node) => node.tag).toSet();
      expect(tags, containsAll({
        'p',
        'strong',
        'em',
        'u',
        'ol',
        'li',
        'code',
        'blockquote',
        'span',
      }));
      expect(tags, isNot(contains('script')));
      expect(tags, isNot(contains('style')));
      expect(_flattenNodes(note.nodes), contains('粗體'));
      expect(_flattenNodes(note.nodes), contains('斜體'));
      expect(_flattenNodes(note.nodes), contains('第二項'));
      expect(_flattenNodes(note.nodes), contains('只保留連結文字'));
      expect(_flattenNodes(note.nodes), isNot(contains('返回正文')));
      expect(_flattenNodes(note.nodes), isNot(contains('shouldNeverAppear')));
      expect(_flattenNodes(note.nodes), isNot(contains('runUnexpectedCode')));
      expect(_flattenNodes(note.nodes), isNot(contains('display: none')));
    });

    test('labels endnotes and accepts an explicitly marked noteref target',
        () {
      final anchor = _element('<a epub:type="noteref" href="#note">1</a>');
      final target = _element(
        '<aside epub:type="endnote" '
        'xmlns:epub="http://www.idpf.org/2007/ops"><p>尾註內容</p></aside>',
      );

      final note = FrameEpubFootnoteResolver.fromTarget(
        anchor: anchor,
        target: target,
      );

      expect(note, isNotNull);
      expect(note!.title, '尾註');
      expect(note.content, '尾註內容');

      final untypedTarget = _element('<aside><p>由連結標記的內容</p></aside>');
      final explicitlyReferenced = FrameEpubFootnoteResolver.fromTarget(
        anchor: anchor,
        target: untypedTarget,
      );
      expect(explicitlyReferenced?.title, '註腳');
      expect(explicitlyReferenced?.content, '由連結標記的內容');
    });

    test('ignores ordinary links to unmarked content and empty targets', () {
      final ordinaryLink = _element('<a href="#note">普通連結</a>');
      final unmarkedTarget = _element('<aside id="note"><p>一般內容</p></aside>');
      expect(
        FrameEpubFootnoteResolver.fromTarget(
          anchor: ordinaryLink,
          target: unmarkedTarget,
        ),
        isNull,
      );

      final markedLink = _element('<a role="doc-noteref" href="#empty">1</a>');
      final emptyTarget = _element('<aside role="doc-footnote"><br/></aside>');
      expect(
        FrameEpubFootnoteResolver.fromTarget(
          anchor: markedLink,
          target: emptyTarget,
        ),
        isNull,
      );
    });

    test('caps extracted note content at the documented limit', () {
      final anchor = _element('<a role="doc-noteref" href="#large">1</a>');
      final target = _element(
        '<aside role="doc-footnote"><p>'
        '${List<String>.filled(FrameEpubFootnoteResolver.maxContentLength + 1, 'x').join()}'
        '</p></aside>',
      );

      final note = FrameEpubFootnoteResolver.fromTarget(
        anchor: anchor,
        target: target,
      );

      expect(note, isNotNull);
      expect(
        note!.content.length,
        FrameEpubFootnoteResolver.maxContentLength,
      );
      expect(
        _flattenNodes(note.nodes).length,
        lessThanOrEqualTo(FrameEpubFootnoteResolver.maxContentLength),
      );
    });
  });
}
