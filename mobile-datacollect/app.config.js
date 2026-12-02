module.exports = ({ config }) => {
  if (process.env.EXPO_PUBLIC_TESTFLIGHT_ENROLLMENT !== '1') return config;
  return {
    ...config,
    ios: {
      ...config.ios,
      entitlements: {
        ...config.ios.entitlements,
        'com.apple.developer.devicecheck.appattest-environment': 'production',
      },
    },
  };
};
