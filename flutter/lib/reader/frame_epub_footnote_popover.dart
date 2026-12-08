import 'dart:math' as math;

import 'package:material_ui/material_ui.dart';

import 'frame_epub_footnote.dart';
import 'frame_epub_footnote_rich_text.dart';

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
                    child: FrameEpubFootnoteRichText(
                      footnote: widget.footnote,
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
