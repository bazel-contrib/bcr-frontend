import encode from "./qrcode.mjs";

window.bcrDrawBrowserWorkerQR = (canvas, url) => {
  const qr = encode(0, "M");
  qr.addData(url);
  qr.make();
  const count = qr.getModuleCount();
  const scale = Math.max(3, Math.ceil(240 / (count + 8)));
  canvas.width = canvas.height = (count + 8) * scale;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("QR rendering is unavailable.");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#000";
  for (let row = 0; row < count; row++) {
    for (let column = 0; column < count; column++) {
      if (qr.isDark(row, column)) context.fillRect((column + 4) * scale, (row + 4) * scale, scale, scale);
    }
  }
};
