// Where the page finds the box's services. Opened on http: straight to each
// service, as always. Opened on https: a browser refuses http:// and ws://
// addresses there, so the package's own web server forwards them on the page's
// address (build/https/https.conf.template): /api to the monitor, /ws to the
// DAPPMANAGER's WAMP router.
export const isSecurePage = () => window.location.protocol === "https:";

export const monitorUrl = (packageUrl: string) => isSecurePage() ? `${window.location.origin}/api` : `http://${packageUrl}:9999`;

export const wampUrl = () => isSecurePage() ? `wss://${window.location.host}/ws` : "ws://wamp.my.ava.do:8080/ws";

// The box's certificate is for *.my.ava.do, which does not cover my.ava.do itself
export const adminUrl = () => isSecurePage() ? "https://admin.my.ava.do" : "http://my.ava.do";
