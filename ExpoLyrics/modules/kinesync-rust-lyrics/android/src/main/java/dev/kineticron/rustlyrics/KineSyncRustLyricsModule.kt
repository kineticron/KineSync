package dev.kineticron.rustlyrics

import android.webkit.CookieManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class KineSyncRustLyricsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("KineSyncRustLyrics")
    AsyncFunction("spotifyLoginCookie") {
      CookieManager.getInstance().getCookie("https://open.spotify.com/api/token")
        ?.split(';')
        ?.map { it.trim() }
        ?.firstOrNull { it.startsWith("sp_dc=") }
        ?.removePrefix("sp_dc=")
    }.runOnQueue(Queues.MAIN)
    AsyncFunction("clearSpotifyLoginCookie") { promise: Promise ->
      val manager = CookieManager.getInstance()
      val tokenUrl = "https://open.spotify.com/api/token"
      val loginUrl = "https://accounts.spotify.com/login"
      val removals = listOf("sp_dc", "sp_key").flatMap { name ->
        listOf(tokenUrl to listOf("/", "/api", "/api/", "/api/token"), loginUrl to listOf("/", "/login"))
          .flatMap { (url, paths) -> paths.flatMap { path ->
            val expired = "$name=; Path=$path; Max-Age=0; Secure"
            listOf(url to expired, url to "$expired; Domain=spotify.com")
          } }
      }
      var failed = false
      fun removeNext(index: Int) {
        if (index == removals.size) {
          manager.flush()
          val remains = listOf(tokenUrl, loginUrl).any { url ->
            manager.getCookie(url)?.split(';')?.any {
              it.trim().substringBefore('=') in listOf("sp_dc", "sp_key")
            } == true
          }
          if (failed || remains) {
            promise.reject("ERR_SPOTIFY_COOKIE_CLEAR", "Spotify login cookies could not be cleared.", null)
          } else {
            promise.resolve(null)
          }
          return
        }
        val (url, expired) = removals[index]
        manager.setCookie(url, expired) { success ->
          failed = failed || success != true
          removeNext(index + 1)
        }
      }
      removeNext(0)
    }.runOnQueue(Queues.MAIN)
    Function("abiVersion") { RustBridge.abiVersion() }
    Function("contentTransitionAvailable") { true }
    Function("monotonicMs") { RustBridge.nowMs() }
    View(KineSyncRustLyricsView::class) {
      Events(if (BuildConfig.DEBUG) arrayOf("onStatus", "onMetrics") else arrayOf("onStatus"))
      Prop("trackJson") { view: KineSyncRustLyricsView, value: String -> view.setTrack(value) }
      Prop("active") { view: KineSyncRustLyricsView, value: Boolean -> view.setActive(value) }
      Prop("limitTo60Fps") { view: KineSyncRustLyricsView, value: Boolean -> view.limitTo60Fps = value }
      if (BuildConfig.DEBUG) {
        AsyncFunction("copyLayout") { view: KineSyncRustLyricsView, promise: Promise -> view.copyLayout(promise) }.runOnQueue(Queues.MAIN)
      }
      AsyncFunction("setAnchor") { view: KineSyncRustLyricsView, value: String -> view.setAnchor(value) }.runOnQueue(Queues.MAIN)
      AsyncFunction("setFollowing") { view: KineSyncRustLyricsView, value: Boolean, epoch: Double, generation: Double, gesture: Boolean -> view.setFollowing(value, epoch, generation, gesture) }.runOnQueue(Queues.MAIN)
      AsyncFunction("reserveTouchEpoch") { view: KineSyncRustLyricsView, value: Boolean, epoch: Double, generation: Double -> view.reserveTouchEpoch(value, epoch, generation) }.runOnQueue(Queues.MAIN)
      AsyncFunction("scrollBy") { view: KineSyncRustLyricsView, dy: Double, epoch: Double, generation: Double -> view.scrollBy(dy, epoch, generation) }.runOnQueue(Queues.MAIN)
      AsyncFunction("fling") { view: KineSyncRustLyricsView, velocity: Double, epoch: Double, generation: Double -> view.fling(velocity, epoch, generation) }.runOnQueue(Queues.MAIN)
      AsyncFunction("hitTest") { view: KineSyncRustLyricsView, x: Double, y: Double, promise: Promise -> view.hitTest(x, y, promise) }.runOnQueue(Queues.MAIN)
    }
    View(EdgeFadeView::class) {}
  }
}
