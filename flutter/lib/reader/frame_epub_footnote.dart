import 'package:xml/xml.dart';

import 'frame_epub_resource_loader.dart';

/// A safe, presentation-ready fragment copied from an EPUB note target.
///
/// Only the element name and text content are retained. Source attributes,
/// styles, URLs, and executable markup are never passed to the Flutter view.
class FrameEpubFootnoteNode {
  const FrameEpubFootnoteNode.text(this.text)
      : tag = '#text',
        children = const [];

  const FrameEpubFootnoteNode.element({
    required this.tag,
    this.children = const [],
  }) : text = null;

  final String tag;
  final String? text;
  final List<FrameEpubFootnoteNode> children;

  bool get isText => tag == '#text';
}

/// Plain-text fallback plus a safe structural representation of an EPUB note.
class FrameEpubFootnote {
  const FrameEpubFootnote({
    required this.title,
    required this.content,
    this.nodes = const [],
  });

  final String title;
  final String content;
  final List<FrameEpubFootnoteNode> nodes;
}

/// Resolves EPUB 3 semantic note links without navigating the reading view.
///
/// Only XHTML documents and fragments inside the current EPUB archive are
/// considered. External links are never fetched.
class FrameEpubFootnoteResolver {
  FrameEpubFootnoteResolver._();

  static const int maxContentLength = 12000;

  static bool isFootnoteReference(XmlElement element) {
    final type = _tokens(element, 'type');
    final role = _tokens(element, 'role');
    final rel = _tokens(element, 'rel');
    final classes = _tokens(element, 'class');
    final classValue = (_attribute(element, 'class') ?? '').toLowerCase();

    final legacyReferenceClass = RegExp(
      r'(?:noteref|footnote[-_ ]?ref|endnote[-_ ]?ref)',
    ).hasMatch(classValue);
    final relationReference = rel.any(
      (token) => token.contains('footnote') || token.contains('endnote'),
    );
    if (type.contains('noteref') ||
        type.contains('doc-noteref') ||
        role.contains('doc-noteref') ||
        role.contains('noteref') ||
        classes.contains('noteref') ||
        classes.contains('footnote-ref') ||
        classes.contains('endnote-ref') ||
        legacyReferenceClass ||
        relationReference) {
      return true;
    }

    // The legacy Reading Room also recognises traditional superscript
    // references that have no explicit EPUB/DPUB marker.
    final insideSuperscript = element.ancestors
            .whereType<XmlElement>()
            .any((ancestor) => ancestor.name.local.toLowerCase() == 'sup') ||
        element.descendants
            .whereType<XmlElement>()
            .any((descendant) => descendant.name.local.toLowerCase() == 'sup');
    final href = _attribute(element, 'href') ?? '';
    return insideSuperscript && href.contains('#');
  }

  static bool isFootnoteTarget(XmlElement element) =>
      _targetType(element) != null;

  static Future<FrameEpubFootnote?> resolve({
    required XmlElement anchor,
    required FrameEpubChapterDocument chapter,
    required FrameEpubResourceLoader resourceLoader,
  }) async {
    final href = _attribute(anchor, 'href');
    if (href == null || href.trim().isEmpty) return null;

    final reference = resourceLoader.resolve(
      href,
      fromPath: chapter.resource.path,
    );
    final fragmentValue = reference.fragment;
    if (!reference.isInternal || fragmentValue.isEmpty) {
      return null;
    }

    final targetPath = reference.path ?? chapter.resource.path;
    XmlDocument targetDocument = chapter.document;
    if (targetPath != chapter.resource.path) {
      // A cross-document lookup is only attempted for an explicitly marked
      // noteref. Ordinary links keep their existing navigation behavior.
      if (!isFootnoteReference(anchor)) return null;
      final resource = resourceLoader.resource(targetPath);
      if (resource == null ||
          resource.kind != FrameEpubResourceKind.document) {
        return null;
      }
      try {
        final xhtml = await resourceLoader.readText(resource);
        targetDocument = XmlDocument.parse(xhtml);
      } on Object {
        return null;
      }
    }

    String fragment;
    try {
      fragment = Uri.decodeComponent(fragmentValue);
    } on FormatException {
      fragment = fragmentValue;
    }

    XmlElement? target;
    for (final element in targetDocument.descendants.whereType<XmlElement>()) {
      final id = _attribute(element, 'id') ?? _attribute(element, 'name');
      if (id == fragment) {
        target = element;
        break;
      }
    }
    if (target == null) return null;
    return fromTarget(anchor: anchor, target: target);
  }

  /// Converts a target element into a readable note when either the link or
  /// the target uses EPUB/DPUB semantic note roles or legacy note markers.
  static FrameEpubFootnote? fromTarget({
    required XmlElement anchor,
    required XmlElement target,
  }) {
    final explicitReference = isFootnoteReference(anchor);
    final targetType = _targetType(target);
    if (!explicitReference && targetType == null) return null;

    final content = _extractText(target);
    if (content.isEmpty) return null;

    return FrameEpubFootnote(
      title: targetType == 'endnote' ? '尾註' : '註腳',
      content: content.length > maxContentLength
          ? content.substring(0, maxContentLength)
          : content,
      nodes: _extractNodes(target),
    );
  }

  static String? _targetType(XmlElement element) {
    final type = _tokens(element, 'type');
    final role = _tokens(element, 'role');
    final classes = _tokens(element, 'class');
    final classValue = (_attribute(element, 'class') ?? '').toLowerCase();
    final id = (_attribute(element, 'id') ??
            _attribute(element, 'name') ??
            '')
        .toLowerCase();

    final legacyFootnoteClass = classValue.contains('footnote');
    final legacyEndnoteClass = classValue.contains('endnote');
    final legacyEndnoteId = id.startsWith('endnote');
    final legacyFootnoteId =
        RegExp(r'^(?:_?ftn|_?fn|footnote)[-_]?\w*').hasMatch(id);

    if (type.contains('endnote') ||
        type.contains('doc-endnote') ||
        type.contains('endnotes') ||
        type.contains('rearnote') ||
        role.contains('doc-endnote') ||
        role.contains('endnote') ||
        classes.contains('endnote') ||
        classes.contains('endnotes') ||
        legacyEndnoteClass ||
        legacyEndnoteId) {
      return 'endnote';
    }
    if (_isFootnoteToken(type) ||
        _isFootnoteToken(role) ||
        classes.contains('footnote') ||
        classes.contains('footnotes') ||
        legacyFootnoteClass ||
        legacyFootnoteId) {
      return 'footnote';
    }
    return null;
  }

  static bool _isFootnoteToken(Set<String> tokens) =>
      tokens.contains('footnote') ||
      tokens.contains('doc-footnote') ||
      tokens.contains('endnote') ||
      tokens.contains('doc-endnote') ||
      tokens.contains('footnotes') ||
      tokens.contains('endnotes') ||
      tokens.contains('rearnote');

  static Set<String> _tokens(XmlElement element, String name) {
    final result = <String>{};
    for (final attribute in element.attributes) {
      if (attribute.name.local.toLowerCase() != name.toLowerCase()) continue;
      result.addAll(
        attribute.value
            .toLowerCase()
            .split(RegExp(r'\s+'))
            .where((token) => token.isNotEmpty),
      );
    }
    return result;
  }

  static String? _attribute(XmlElement element, String name) {
    for (final attribute in element.attributes) {
      if (attribute.name.local.toLowerCase() == name.toLowerCase()) {
        return attribute.value;
      }
    }
    return null;
  }

  static List<FrameEpubFootnoteNode> _extractNodes(XmlElement target) {
    const allowedTags = {
      'p',
      'div',
      'span',
      'em',
      'strong',
      'b',
      'i',
      'u',
      'sup',
      'sub',
      'br',
      'ul',
      'ol',
      'li',
      'blockquote',
      'code',
    };
    const discardedTags = {
      'script',
      'style',
      'iframe',
      'object',
      'embed',
      'svg',
      'video',
      'audio',
      'canvas',
    };

    var remaining = maxContentLength;

    FrameEpubFootnoteNode? copy(XmlNode node) {
      if (remaining <= 0) return null;
      if (node is XmlText) {
        final value = node.value;
        if (value.isEmpty) return null;
        final safeText = value.length > remaining
            ? value.substring(0, remaining)
            : value;
        remaining -= safeText.length;
        return safeText.isEmpty ? null : FrameEpubFootnoteNode.text(safeText);
      }
      if (node is! XmlElement) return null;

      final tag = node.name.local.toLowerCase();
      if (discardedTags.contains(tag)) return null;

      final type = _tokens(node, 'type');
      final role = _tokens(node, 'role');
      final rel = _tokens(node, 'rel');
      if (type.contains('backlink') ||
          role.contains('doc-backlink') ||
          role.contains('backlink') ||
          rel.contains('back')) {
        return null;
      }

      final children = <FrameEpubFootnoteNode>[];
      for (final child in node.children) {
        final copied = copy(child);
        if (copied != null) children.add(copied);
        if (remaining <= 0) break;
      }
      if (children.isEmpty && tag != 'br') return null;

      // Mirror the legacy Reader's tag allowlist. Unknown wrappers are kept
      // only as neutral spans; no source attributes or URL targets survive.
      return FrameEpubFootnoteNode.element(
        tag: allowedTags.contains(tag) ? tag : 'span',
        children: List.unmodifiable(children),
      );
    }

    final nodes = <FrameEpubFootnoteNode>[];
    for (final child in target.children) {
      final copied = copy(child);
      if (copied != null) nodes.add(copied);
      if (remaining <= 0) break;
    }
    return List.unmodifiable(nodes);
  }

  static String _extractText(XmlElement target) {
    final output = StringBuffer();
    const blockTags = {
      'address',
      'article',
      'blockquote',
      'dd',
      'div',
      'dl',
      'dt',
      'figcaption',
      'h1',
      'h2',
      'h3',
      'h4',
      'h5',
      'h6',
      'li',
      'ol',
      'p',
      'pre',
      'section',
      'table',
      'tr',
      'ul',
    };

    void lineBreak() {
      final current = output.toString();
      if (current.isNotEmpty && !current.endsWith('\n')) output.write('\n');
    }

    void visit(XmlNode node) {
      if (node is XmlText) {
        output.write(node.value);
        return;
      }
      if (node is! XmlElement) return;

      final tag = node.name.local.toLowerCase();
      final role = _tokens(node, 'role');
      final rel = _tokens(node, 'rel');
      if (tag == 'script' ||
          tag == 'style' ||
          role.contains('doc-backlink') ||
          role.contains('backlink') ||
          rel.contains('back')) {
        return;
      }

      final block = blockTags.contains(tag);
      if (block) lineBreak();
      if (tag == 'br') {
        lineBreak();
      } else {
        for (final child in node.children) {
          visit(child);
        }
      }
      if (block) lineBreak();
    }

    visit(target);
    final lines = output
        .toString()
        .replaceAll('\r\n', '\n')
        .replaceAll('\r', '\n')
        .split('\n')
        .map((line) => line.replaceAll(RegExp(r'[\t \u00A0]+'), ' ').trim())
        .where((line) => line.isNotEmpty)
        .toList();
    return lines.join('\n').trim();
  }
}
