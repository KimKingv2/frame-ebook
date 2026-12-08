import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';

import 'frame_epub_footnote.dart';

/// A legacy-style footnote preview positioned inside the reader frame.
///
/// [hostRect] and [anchorPosition] use the root Overlay's local coordinate
/// space. Keeping the overlay outside the chapter subtree means dismissing it
/// never rebuilds or navigates the active reading surface.
class FrameEpubFootnotePopover extends StatefulWidget {
  const FrameEpubFootnotePopover({
    required this.footnote,
    required this.hostRect,
    required this.anchorPosition,
    required this.onDismiss,
    super.key,
  });

  final FrameEpubFootnote footnote;
  final Rect hostRect;
  final Offset anchorPosition;
  final VoidCallback onDismiss;

  @override
  State<FrameEpubFootnotePopover> createState() =>
      _FrameEpubFootnotePopoverState();
}

class _FrameEpubFootnotePopoverState extends State<FrameEpubFootnotePopover> {
  final GlobalKey _surfaceKey = GlobalKey();
  double? _measuredHeight;
  bool _measurementScheduled = false;

  void _scheduleMeasurement() {
    if (_measurementScheduled) return;
    _measurementScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _measurementScheduled = false;
      if (!mounted) return;
      final renderObject = _surfaceKey.currentContext?.findRenderObject();
      if (renderObject is! RenderBox || !renderObject.hasSize) return;
      final height = renderObject.size.height;
      if (_measuredHeight == null || (height - _measuredHeight!).abs() > .5) {
        setState(() => _measuredHeight = height);
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, constraints) {
        final mediaSize = MediaQuery.sizeOf(context);
        final viewportWidth = constraints.maxWidth.isFinite
            ? constraints.maxWidth
            : mediaSize.width;
        final viewportHeight = constraints.maxHeight.isFinite
            ? constraints.maxHeight
            : mediaSize.height;
        final viewportRect =
            Rect.fromLTWH(0, 0, viewportWidth, viewportHeight);
        final requestedBounds = widget.hostRect.intersect(viewportRect);
        final bounds = requestedBounds.width > 20 && requestedBounds.height > 42
            ? requestedBounds
            : viewportRect;
        final compact = viewportWidth <= 820;
        final horizontalInset = compact ? 20.0 : 28.0;
        final width = math.min(480.0, math.max(1.0, bounds.width - horizontalInset));
        final maxHeight = math.max(
          42.0,
          math.min(
            bounds.height * (compact ? .52 : .48),
            compact ? 390.0 : 380.0,
          ),
        );
        final measuredHeight =
            (_measuredHeight ?? maxHeight).clamp(42.0, maxHeight).toDouble();
        final anchorX = (widget.anchorPosition.dx - bounds.left)
            .clamp(0.0, bounds.width)
            .toDouble();
        final anchorY = (widget.anchorPosition.dy - bounds.top)
            .clamp(0.0, bounds.height)
            .toDouble();
        final minLeft = math.min(10.0, math.max(0.0, (bounds.width - width) / 2));
        final maxLeft = math.max(minLeft, bounds.width - width - 10);
        final left = (anchorX - width / 2)
            .clamp(minLeft, maxLeft)
            .toDouble();
        final below = anchorY + 18;
        final above = anchorY - measuredHeight - 12;
        final fitsBelow = below + measuredHeight <= bounds.height - 10;
        final preferredTop = fitsBelow
            ? below
            : above >= 10
                ? above
                : (bounds.height - measuredHeight) / 2;
        final maxTop = math.max(10.0, bounds.height - measuredHeight - 10);
        final top = preferredTop.clamp(10.0, maxTop).toDouble();

        _scheduleMeasurement();

        return Stack(
          key: const ValueKey('reader-footnote-overlay'),
          fit: StackFit.expand,
          children: [
            Positioned.fromRect(
              rect: bounds,
              child: Semantics(
                label: '關閉註腳預覽',
                button: true,
                child: GestureDetector(
                  key: const ValueKey('reader-footnote-dismiss-barrier'),
                  behavior: HitTestBehavior.opaque,
                  onTap: widget.onDismiss,
                  child: const ColoredBox(color: Colors.transparent),
                ),
              ),
            ),
            Positioned(
              left: bounds.left + left,
              top: bounds.top + top,
              width: width,
              child: _buildSurface(maxHeight),
            ),
          ],
        );
      },
    );
  }

  List<InlineSpan> _buildFootnoteSpans(
    List<FrameEpubFootnoteNode> nodes,
    TextStyle baseStyle, {
    bool inlineContext = false,
    int listDepth = 0,
  }) {
    final spans = <InlineSpan>[];

    void separateBlock() {
      if (spans.isNotEmpty) spans.add(const TextSpan(text: '\\n\\n'));
    }

    for (final node in nodes) {
      if (node.isText) {
        final value = node.text ?? '';
        if (!inlineContext && value.trim().isEmpty) continue;
        final normalized = value
            .replaceAll(RegExp(r'[\\t\\r\\n\\u00A0]+'), ' ')
            .replaceAll(RegExp(r' {2,}'), ' ');
        if (normalized.isNotEmpty) spans.add(TextSpan(text: normalized));
        continue;
      }

      final tag = node.tag;
      if (tag == 'br') {
        spans.add(const TextSpan(text: '\\n'));
        continue;
      }

      if (tag == 'ul' || tag == 'ol') {
        final items = node.children.where((child) => child.tag == 'li').toList();
        if (items.isEmpty) continue;
        separateBlock();
        for (var i = 0; i < items.length; i++) {
          final marker = tag == 'ol' ? '${i + 1}.' : '•';
          spans.add(
            TextSpan(
              text: '${'  ' * listDepth}$marker ',
              style: const TextStyle(
                color: Color(0xFFCBB9EF),
                fontWeight: FontWeight.w600,
              ),
            ),
          );
          spans.addAll(
            _buildFootnoteSpans(
              items[i].children,
              baseStyle,
              inlineContext: true,
              listDepth: listDepth + 1,
            ),
          );
          if (i < items.length - 1) {
            spans.add(const TextSpan(text: '\\n'));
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
        final children = _buildFootnoteSpans(
          node.children,
          baseStyle,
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
        final children = _buildFootnoteSpans(
          node.children,
          baseStyle,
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

      if (RegExp(r'^h[1-6]    final compact = MediaQuery.sizeOf(context).width <= 820;
    return KeyedSubtree(
      key: const ValueKey('reader-footnote-popover-surface'),
      child: Container(
        key: _surfaceKey,
        constraints: BoxConstraints(maxHeight: maxHeight),
      decoration: BoxDecoration(
        color: const Color(0xF71C1727),
        border: Border.all(color: const Color(0x58C1AAEE)),
        borderRadius: BorderRadius.circular(compact ? 13 : 15),
        boxShadow: const [
          BoxShadow(
            color: Color(0x94000000),
            blurRadius: 60,
            offset: Offset(0, 20),
          ),
          BoxShadow(
            color: Color(0x0EFFFFFF),
            blurRadius: 0,
            offset: Offset(0, 1),
          ),
        ],
      ),
      child: ClipRRect(
        borderRadius: BorderRadius.circular(compact ? 13 : 15),
        child: Material(
          color: const Color(0xF71C1727),
          child: Padding(
            padding: EdgeInsets.fromLTRB(
              compact ? 13 : 16,
              0,
              compact ? 13 : 16,
              compact ? 12 : 14,
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Container(
                  height: 42,
                  decoration: const BoxDecoration(
                    color: Color(0xF71C1727),
                    border: Border(
                      bottom: BorderSide(color: Color(0x29C1AAEE)),
                    ),
                  ),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          widget.footnote.title,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            color: Color(0xFFCBB9EF),
                            fontSize: 11,
                            letterSpacing: .5,
                            fontWeight: FontWeight.w500,
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Material(
                        color: const Color(0x0DFFFFFF),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(9),
                          side: const BorderSide(color: Color(0x2EC1AAEE)),
                        ),
                        child: InkWell(
                          key: const ValueKey('reader-footnote-close-button'),
                          borderRadius: BorderRadius.circular(9),
                          onTap: widget.onDismiss,
                          child: const SizedBox(
                            width: 30,
                            height: 30,
                            child: Icon(
                              Icons.close_rounded,
                              size: 17,
                              color: Color(0xFFE8DEF6),
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 9),
                Flexible(
                  child: SingleChildScrollView(
                    child: widget.footnote.nodes.isEmpty
                        ? SelectableText(
                            widget.footnote.content,
                            style: TextStyle(
                              color: const Color(0xFFE4DCEB),
                              fontSize: compact ? 11 : 12,
                              height: compact ? 1.75 : 1.8,
                            ),
                          )
                        : SelectableText.rich(
                            TextSpan(
                              children: _buildFootnoteSpans(
                                widget.footnote.nodes,
                                TextStyle(
                                  color: const Color(0xFFE4DCEB),
                                  fontSize: compact ? 11 : 12,
                                  height: compact ? 1.75 : 1.8,
                                ),
                              ),
                            ),
                            style: TextStyle(
                              color: const Color(0xFFE4DCEB),
                              fontSize: compact ? 11 : 12,
                              height: compact ? 1.75 : 1.8,
                            ),
                          ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
      ),
    );
  }
}
).hasMatch(tag) || tag == 'pre') {
        final children = _buildFootnoteSpans(
          node.children,
          baseStyle,
          inlineContext: true,
          listDepth: listDepth,
        );
        if (children.isEmpty) continue;
        separateBlock();
        final scale = tag == 'pre' ? 1.0 : 1.08;
        spans.add(
          TextSpan(
            style: TextStyle(
              fontSize: (baseStyle.fontSize ?? 12) * scale,
              fontWeight: tag == 'pre' ? FontWeight.w400 : FontWeight.w600,
              fontFamily: tag == 'pre' ? 'monospace' : null,
              color: tag == 'pre' ? const Color(0xFFD6C9EB) : null,
            ),
            children: children,
          ),
        );
        continue;
      }

      final children = _buildFootnoteSpans(
        node.children,
        baseStyle,
        inlineContext: true,
        listDepth: listDepth,
      );
      if (children.isEmpty) continue;

      TextStyle? style;
      switch (tag) {
        case 'strong':
        case 'b':
          style = const TextStyle(fontWeight: FontWeight.w700);
          break;
        case 'em':
        case 'i':
          style = const TextStyle(fontStyle: FontStyle.italic);
          break;
        case 'u':
          style = const TextStyle(decoration: TextDecoration.underline);
          break;
        case 'sup':
        case 'sub':
          style = TextStyle(fontSize: (baseStyle.fontSize ?? 12) * .75);
          break;
        case 'code':
          style = const TextStyle(
            fontFamily: 'monospace',
            color: Color(0xFFD6C9EB),
            backgroundColor: Color(0x332E263A),
          );
          break;
      }
      spans.add(TextSpan(style: style, children: children));
    }

    return spans;
  }

  Widget _buildSurface(double maxHeight) {
    final compact = MediaQuery.sizeOf(context).width <= 820;
    return KeyedSubtree(
      key: const ValueKey('reader-footnote-popover-surface'),
      child: Container(
        key: _surfaceKey,
        constraints: BoxConstraints(maxHeight: maxHeight),
      decoration: BoxDecoration(
        color: const Color(0xF71C1727),
        border: Border.all(color: const Color(0x58C1AAEE)),
        borderRadius: BorderRadius.circular(compact ? 13 : 15),
        boxShadow: const [
          BoxShadow(
            color: Color(0x94000000),
            blurRadius: 60,
            offset: Offset(0, 20),
          ),
          BoxShadow(
            color: Color(0x0EFFFFFF),
            blurRadius: 0,
            offset: Offset(0, 1),
          ),
        ],
      ),
      child: ClipRRect(
        borderRadius: BorderRadius.circular(compact ? 13 : 15),
        child: Material(
          color: const Color(0xF71C1727),
          child: Padding(
            padding: EdgeInsets.fromLTRB(
              compact ? 13 : 16,
              0,
              compact ? 13 : 16,
              compact ? 12 : 14,
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Container(
                  height: 42,
                  decoration: const BoxDecoration(
                    color: Color(0xF71C1727),
                    border: Border(
                      bottom: BorderSide(color: Color(0x29C1AAEE)),
                    ),
                  ),
                  child: Row(
                    children: [
                      Expanded(
                        child: Text(
                          widget.footnote.title,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: const TextStyle(
                            color: Color(0xFFCBB9EF),
                            fontSize: 11,
                            letterSpacing: .5,
                            fontWeight: FontWeight.w500,
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Material(
                        color: const Color(0x0DFFFFFF),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(9),
                          side: const BorderSide(color: Color(0x2EC1AAEE)),
                        ),
                        child: InkWell(
                          key: const ValueKey('reader-footnote-close-button'),
                          borderRadius: BorderRadius.circular(9),
                          onTap: widget.onDismiss,
                          child: const SizedBox(
                            width: 30,
                            height: 30,
                            child: Icon(
                              Icons.close_rounded,
                              size: 17,
                              color: Color(0xFFE8DEF6),
                            ),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 9),
                Flexible(
                  child: SingleChildScrollView(
                    child: SelectableText(
                      widget.footnote.content,
                      style: TextStyle(
                        color: const Color(0xFFE4DCEB),
                        fontSize: compact ? 11 : 12,
                        height: compact ? 1.75 : 1.8,
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
      ),
    );
  }
}
