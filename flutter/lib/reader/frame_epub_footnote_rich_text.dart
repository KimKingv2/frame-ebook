import 'package:material_ui/material_ui.dart';

import 'frame_epub_footnote.dart';

/// Renders the resolver's attribute-free XHTML fragment with a small,
/// explicit set of presentation rules. Links remain inert text.
class FrameEpubFootnoteRichText extends StatelessWidget {
  const FrameEpubFootnoteRichText({
    required this.footnote,
    required this.style,
    super.key,
  });

  final FrameEpubFootnote footnote;
  final TextStyle style;

  @override
  Widget build(BuildContext context) {
    if (footnote.nodes.isEmpty) {
      return SelectableText(footnote.content, style: style);
    }

    return SelectableText.rich(
      TextSpan(
        style: style,
        children: _renderNodes(footnote.nodes, inlineContext: false),
      ),
      style: style,
    );
  }

  List<InlineSpan> _renderNodes(
    List<FrameEpubFootnoteNode> nodes, {
    required bool inlineContext,
    int listDepth = 0,
  }) {
    final spans = <InlineSpan>[];

    void separateBlock() {
      if (spans.isNotEmpty) spans.add(const TextSpan(text: '\n\n'));
    }

    for (final node in nodes) {
      if (node.isText) {
        final raw = node.text ?? '';
        if (!inlineContext && raw.trim().isEmpty) continue;

        final normalized = raw
            .replaceAll(RegExp(r'[\t\r\n\u00A0]+'), ' ')
            .replaceAll(RegExp(r' {2,}'), ' ');
        if (normalized.isNotEmpty) spans.add(TextSpan(text: normalized));
        continue;
      }

      final tag = node.tag;
      if (tag == 'br') {
        spans.add(const TextSpan(text: '\n'));
        continue;
      }

      if (tag == 'ul' || tag == 'ol') {
        final items = node.children.where((child) => child.tag == 'li').toList();
        if (items.isEmpty) continue;
        separateBlock();

        for (var i = 0; i < items.length; i++) {
          final indent = List<String>.filled(listDepth, '  ').join();
          final itemNumber = i + 1;
          final marker = tag == 'ol' ? '$itemNumber. ' : '• ';
          spans.add(
            TextSpan(
              text: '$indent$marker',
              style: const TextStyle(
                color: Color(0xFFCBB9EF),
                fontWeight: FontWeight.w600,
              ),
            ),
          );
          spans.addAll(
            _renderNodes(
              items[i].children,
              inlineContext: true,
              listDepth: listDepth + 1,
            ),
          );
          if (i < items.length - 1) {
            spans.add(const TextSpan(text: '\n'));
          }
        }
        continue;
      }

      if (tag == 'p' ||
          tag == 'div' ||
          tag == 'section' ||
          tag == 'article' ||
          tag == 'address' ||
          tag == 'dl' ||
          tag == 'dt' ||
          tag == 'dd' ||
          tag == 'figcaption' ||
          tag == 'table' ||
          tag == 'tr' ||
          tag == 'li') {
        final children = _renderNodes(
          node.children,
          inlineContext: tag == 'p' || tag == 'li',
          listDepth: listDepth,
        );
        if (children.isEmpty) continue;
        separateBlock();

        if (tag == 'li') {
          spans.add(
            const TextSpan(
              text: '• ',
              style: TextStyle(
                color: Color(0xFFCBB9EF),
                fontWeight: FontWeight.w600,
              ),
            ),
          );
        }
        spans.add(TextSpan(children: children));
        continue;
      }

      if (tag == 'blockquote') {
        final children = _renderNodes(
          node.children,
          inlineContext: true,
          listDepth: listDepth,
        );
        if (children.isEmpty) continue;
        separateBlock();
        spans.add(
          TextSpan(
            text: '│ ',
            style: const TextStyle(
              color: Color(0xFFB99AE8),
              fontWeight: FontWeight.w600,
            ),
            children: children,
          ),
        );
        continue;
      }

      if (tag == 'h1' ||
          tag == 'h2' ||
          tag == 'h3' ||
          tag == 'h4' ||
          tag == 'h5' ||
          tag == 'h6' ||
          tag == 'pre') {
        final children = _renderNodes(
          node.children,
          inlineContext: true,
          listDepth: listDepth,
        );
        if (children.isEmpty) continue;
        separateBlock();
        final isPreformatted = tag == 'pre';
        spans.add(
          TextSpan(
            style: TextStyle(
              fontSize: (style.fontSize ?? 12) * (isPreformatted ? 1 : 1.08),
              fontWeight:
                  isPreformatted ? FontWeight.w400 : FontWeight.w600,
              fontFamily: isPreformatted ? 'monospace' : null,
              color: isPreformatted ? const Color(0xFFD6C9EB) : null,
            ),
            children: children,
          ),
        );
        continue;
      }

      final children = _renderNodes(
        node.children,
        inlineContext: true,
        listDepth: listDepth,
      );
      if (children.isEmpty) continue;

      TextStyle? inlineStyle;
      switch (tag) {
        case 'strong':
        case 'b':
          inlineStyle = const TextStyle(fontWeight: FontWeight.w700);
          break;
        case 'em':
        case 'i':
          inlineStyle = const TextStyle(fontStyle: FontStyle.italic);
          break;
        case 'u':
          inlineStyle = const TextStyle(decoration: TextDecoration.underline);
          break;
        case 'sup':
        case 'sub':
          inlineStyle = TextStyle(fontSize: (style.fontSize ?? 12) * .75);
          break;
        case 'code':
          inlineStyle = const TextStyle(
            fontFamily: 'monospace',
            color: Color(0xFFD6C9EB),
            backgroundColor: Color(0x332E263A),
          );
          break;
      }
      spans.add(TextSpan(style: inlineStyle, children: children));
    }

    return spans;
  }
}
