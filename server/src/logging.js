export const LOGGER_OPTIONS = {
  redact: {
    paths: ["req.headers.authorization"],
    remove: true,
  },
};
