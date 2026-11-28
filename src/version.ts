// Bump when the HTTP API contract changes in a way the web app depends on. The web app compares
// this with the value it was built against and warns when the running server is out of date
// (e.g. code was updated but `npm start` was not restarted).
export const API_VERSION = 5;
