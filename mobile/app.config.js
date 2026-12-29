// EAS can supply Firebase's Android client config as a file variable. This
// is not the FCM service-account key, which belongs only in EAS credentials.
module.exports = ({ config }) => {
  const googleServicesFile = process.env.GOOGLE_SERVICES_JSON;
  if (!googleServicesFile) return config;
  return { ...config, android: { ...config.android, googleServicesFile } };
};
