Pod::Spec.new do |s|
  s.name = 'ReelAppAttest'
  s.version = '0.1.0'
  s.summary = 'App Attest enrollment for Reel Ratings'
  s.description = s.summary
  s.homepage = 'https://micahlai.com'
  s.license = { :type => 'Private' }
  s.author = 'Reel Ratings'
  s.source = { :path => '.' }
  s.platform = :ios, '16.4'
  s.swift_version = '5.9'
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '**/*.swift'
end
