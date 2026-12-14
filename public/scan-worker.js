// Decode locally, off the UI thread. Only created while a scanner is in use.
importScripts('./vendor/jsqr-1.4.0.js')
self.onmessage = ({data:{pixels,photo}}) => {
  const {data,width,height}=pixels
  const qr=self.jsQR(data,width,height,{inversionAttempts:photo?'attemptBoth':'dontInvert'})
  self.postMessage(qr?.data ?? null)
}
