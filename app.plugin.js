const { withEntitlementsPlist, withInfoPlist } = require('expo/config-plugins');

const join = (list, item) => [...new Set([...(list ?? []), item])];

/** `container` as in the developer portal, such as iCloud.com.example.app. */
module.exports = (config, { container, environment = 'Production' } = {}) => {
  if (!container?.startsWith('iCloud.'))
    throw new Error('expo-sqlite-icloud: `container` has to be an iCloud container, such as iCloud.com.example.app');
  if (!['Production', 'Development'].includes(environment))
    throw new Error('expo-sqlite-icloud: `environment` has to be Production or Development');
  config = withEntitlementsPlist(config, (item) => {
    const plist = item.modResults;
    plist['com.apple.developer.icloud-services'] = join(plist['com.apple.developer.icloud-services'], 'CloudKit');
    plist['com.apple.developer.icloud-container-identifiers'] = join(
      plist['com.apple.developer.icloud-container-identifiers'],
      container,
    );
    plist['com.apple.developer.icloud-container-environment'] = environment;
    // Xcode puts in the right one for the App Store.
    plist['aps-environment'] ??= 'development';
    return item;
  });
  return withInfoPlist(config, (item) => {
    item.modResults.UIBackgroundModes = join(item.modResults.UIBackgroundModes, 'remote-notification');
    return item;
  });
};
