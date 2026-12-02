const { withPodfile } = require('expo/config-plugins');

module.exports = config => withPodfile(config, configWithPodfile => {
  const podfile = configWithPodfile.modResults;
  const marker = '# Apply the app deployment floor to CocoaPods resource bundles.';
  if (podfile.contents.includes(marker)) return configWithPodfile;
  const hook = /(^  post_install do \|installer\|\n[\s\S]*?)(^  end$)/m;
  if (!hook.test(podfile.contents)) throw new Error('Expected the Expo Podfile post_install hook');
  const minimum = `
    ${marker}
    minimum_ios = podfile_properties['ios.deploymentTarget'] || '16.4'
    installer.pods_project.targets.each do |pod_target|
      pod_target.build_configurations.each do |build_config|
        setting = build_config.build_settings['IPHONEOS_DEPLOYMENT_TARGET']
        if setting.is_a?(String) && setting.match?(/\\A\\d+(\\.\\d+)*\\z/) && Gem::Version.new(setting) < Gem::Version.new(minimum_ios)
          build_config.build_settings['IPHONEOS_DEPLOYMENT_TARGET'] = minimum_ios
        end
      end
    end
`;
  podfile.contents = podfile.contents.replace(hook, (_match, body, end) => body + minimum + end);
  return configWithPodfile;
});
