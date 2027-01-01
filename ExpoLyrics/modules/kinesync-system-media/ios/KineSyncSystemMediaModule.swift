import ExpoModulesCore
import MediaPlayer
import UIKit

public final class KineSyncSystemMediaModule: Module {
  private var observers: [NSObjectProtocol] = []
  private var artworkID = ""
  private var artwork = ""

  public func definition() -> ModuleDefinition {
    Name("KineSyncSystemMedia")
    Events("onChange")
    AsyncFunction("requestAccess") { (promise: Promise) in
      if MPMediaLibrary.authorizationStatus() == .denied {
        UIApplication.shared.open(URL(string: UIApplication.openSettingsURLString)!)
        promise.resolve(nil)
      } else {
        MPMediaLibrary.requestAuthorization { _ in promise.resolve(nil) }
      }
    }.runOnQueue(.main)
    AsyncFunction("snapshot") { self.snapshot() }.runOnQueue(.main)
    AsyncFunction("stop") { self.stop() }.runOnQueue(.main)
    AsyncFunction("command") { (session: String, revision: String, action: String, position: Double) -> Bool in
      guard session == "apple-music", MPMediaLibrary.authorizationStatus() == .authorized else { return false }
      let player = MPMusicPlayerController.systemMusicPlayer
      guard let item = player.nowPlayingItem, self.identity(item) == revision,
            self.actions(player, item).contains(action) else { return false }
      switch action {
      case "play": player.play()
      case "pause": player.pause()
      case "next": player.skipToNextItem()
      case "previous": player.skipToPreviousItem()
      case "seek": player.currentPlaybackTime = min(item.playbackDuration, max(0, position / 1000))
      default: return false
      }
      return true
    }.runOnQueue(.main)
    OnDestroy { DispatchQueue.main.async { self.stop() } }
  }

  private func stop() {
    guard !observers.isEmpty else { return }
    for observer in observers { NotificationCenter.default.removeObserver(observer) }
    observers.removeAll()
    MPMusicPlayerController.systemMusicPlayer.endGeneratingPlaybackNotifications()
    artworkID = ""
    artwork = ""
  }

  private func identity(_ item: MPMediaItem) -> String {
    [String(item.persistentID), item.playbackStoreID, item.title ?? "", item.artist ?? "",
     item.albumTitle ?? "", String(item.playbackDuration)].joined(separator: "\u{0}")
  }

  private func actions(_ player: MPMusicPlayerController, _ item: MPMediaItem) -> [String] {
    guard [.playing, .paused, .stopped].contains(player.playbackState) else { return [] }
    var result = ["previous", "next", player.playbackState == .playing ? "pause" : "play"]
    if item.playbackDuration.isFinite && item.playbackDuration > 0 { result.append("seek") }
    return result
  }

  private func snapshot() -> [String: Any] {
    guard MPMediaLibrary.authorizationStatus() == .authorized else {
      stop()
      return ["status": "denied", "players": []]
    }
    let player = MPMusicPlayerController.systemMusicPlayer
    if observers.isEmpty {
      observers = [Notification.Name.MPMusicPlayerControllerNowPlayingItemDidChange,
                   Notification.Name.MPMusicPlayerControllerPlaybackStateDidChange].map { name in
        NotificationCenter.default.addObserver(forName: name, object: player, queue: .main) { [weak self] _ in
          self?.sendEvent("onChange", [:])
        }
      }
      player.beginGeneratingPlaybackNotifications()
    }
    guard let item = player.nowPlayingItem else { return ["status": "ready", "players": []] }
    let revision = identity(item)
    if artworkID != revision {
      artworkID = revision
      artwork = item.artwork?.image(at: CGSize(width: 480, height: 480))?
        .jpegData(compressionQuality: 0.8).map { "data:image/jpeg;base64," + $0.base64EncodedString() } ?? ""
    }
    let position = player.currentPlaybackTime
    let row: [String: Any] = [
      "session": "apple-music", "player": "com.apple.Music", "name": "Apple Music",
      "revision": revision, "id": String(item.persistentID), "storeId": item.playbackStoreID,
      "title": item.title ?? "", "artist": item.artist ?? "", "album": item.albumTitle ?? "",
      "durationMs": item.playbackDuration.isFinite ? max(0, item.playbackDuration * 1000) : 0,
      "artworkUrl": artwork, "playing": player.playbackState == .playing, "speed": 1.0,
      "positionMs": position.isFinite ? position * 1000 : -1, "ageMs": 0,
      "actions": actions(player, item)
    ]
    return ["status": "ready", "players": [row]]
  }
}
