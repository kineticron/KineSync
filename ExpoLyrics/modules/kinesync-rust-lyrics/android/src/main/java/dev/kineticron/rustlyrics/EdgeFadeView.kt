package dev.kineticron.rustlyrics

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Shader
import android.view.View
import android.view.ViewGroup
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.views.ExpoView

/**
 * Fades the lyrics out above the player controls. The first child is the mask, an opaque part
 * followed by a soft part. It is only measured, never drawn. The second child is the lyrics.
 *
 * MaskedView draws the same mask through a full size bitmap, which it paints again on the CPU for
 * every frame the controls move, and a full size layer. Here only the soft part needs a layer.
 */
class EdgeFadeView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val placement = Matrix()
  private val gradient = LinearGradient(0f, 0f, 0f, 1f, Color.BLACK, Color.TRANSPARENT, Shader.TileMode.CLAMP)
  private val paint = Paint().apply { xfermode = PorterDuffXfermode(PorterDuff.Mode.DST_IN) }

  // React Native places the children.
  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) =
    setMeasuredDimension(MeasureSpec.getSize(widthMeasureSpec), MeasureSpec.getSize(heightMeasureSpec))
  override fun onLayout(changed: Boolean, l: Int, t: Int, r: Int, b: Int) = Unit

  override fun onDescendantInvalidated(child: View, target: View) {
    super.onDescendantInvalidated(child, target)
    if (child === getChildAt(0)) invalidate()
  }

  override fun dispatchDraw(canvas: Canvas) {
    val mask = getChildAt(0) as? ViewGroup ?: return
    val lyrics = getChildAt(1) ?: return
    val edge = mask.getChildAt(0)?.height ?: return
    val fade = mask.getChildAt(1)?.height ?: return
    val whole = canvas.save()
    canvas.clipRect(0, 0, width, edge)
    drawChild(canvas, lyrics, drawingTime)
    canvas.restoreToCount(whole)
    if (fade <= 0) return
    canvas.clipRect(0, edge, width, edge + fade)
    canvas.saveLayer(null, null)
    drawChild(canvas, lyrics, drawingTime)
    placement.setScale(1f, fade.toFloat())
    placement.postTranslate(0f, edge.toFloat())
    gradient.setLocalMatrix(placement)
    paint.shader = gradient
    canvas.drawPaint(paint)
    canvas.restoreToCount(whole)
  }
}
