// Inside the preview, the dealer console borrows the parent page's in-browser game server.
window.io = (ns, opts) => window.parent.__fakeIo(ns, opts);
