Pod::Spec.new do |s|
  s.name = 'KineSyncSystemMedia'
  s.version = '0.1.0'
  s.summary = 'Apple Music playback observations'
  s.description = s.summary
  s.license = { :type => 'GPL-3.0-only' }
  s.author = 'Kineticron'
  s.homepage = 'https://github.com/kineticron/KineSync'
  s.source = { :git => 'https://github.com/kineticron/KineSync.git' }
  s.platform = :ios, '16.4'
  s.swift_version = '5.0'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks = 'MediaPlayer', 'UIKit'
  s.source_files = '*.swift'
end
