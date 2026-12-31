import React, { useRef, useState, useEffect, useCallback } from 'react';
import { Camera, RefreshCw, CheckCircle, Shield } from 'lucide-react';

interface SelfieCaptureProps {
  onCapture: (base64Photo: string) => void;
  candidateName: string;
}

export const SelfieCapture: React.FC<SelfieCaptureProps> = ({ onCapture, candidateName }) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  // Generation guard: a getUserMedia promise that resolves after unmount or
  // after a newer request must stop its tracks immediately instead of
  // leaving the candidate's camera running with nothing showing it.
  const requestIdRef = useRef(0);
  const [photo, setPhoto] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cameraReady, setCameraReady] = useState<boolean>(false);
  const [starting, setStarting] = useState<boolean>(false);

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraReady(false);
  }, []);

  const startCamera = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    stopCamera();
    setError(null);
    setStarting(true);
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new DOMException('Camera is not available in this browser or context.', 'NotSupportedError');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false
      });
      if (requestId !== requestIdRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      stream.getVideoTracks().forEach((track) => {
        track.onended = () => {
          if (streamRef.current === stream) {
            stopCamera();
            setError('The camera stopped unexpectedly. Please check it is not in use by another app, then retry.');
          }
        };
      });
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
    } catch (err) {
      if (requestId !== requestIdRef.current) return;
      const name = err instanceof DOMException ? err.name : '';
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        setError('Camera access was blocked. Please allow camera permission for this site in your browser settings, then retry.');
      } else if (name === 'NotFoundError' || name === 'OverconstrainedError') {
        setError('No camera was found on this device. Please connect a camera, then retry.');
      } else if (name === 'NotReadableError') {
        setError('The camera could not be started — it may be in use by another app. Close that app, then retry.');
      } else if (name === 'NotSupportedError') {
        setError('This browser cannot access the camera here. Please open the interview link in a current browser over HTTPS.');
      } else {
        setError('Please allow camera permissions to verify your identity before starting the interview.');
      }
    } finally {
      if (requestId === requestIdRef.current) {
        setStarting(false);
      }
    }
  }, [stopCamera]);

  useEffect(() => {
    void startCamera();
    return () => {
      requestIdRef.current += 1;
      stopCamera();
    };
  }, [startCamera, stopCamera]);

  // Attach the live stream when the <video> (re)mounts, e.g. after Retake
  // swaps the captured <img> back to the preview before getUserMedia resolves.
  const attachVideo = useCallback((node: HTMLVideoElement | null) => {
    videoRef.current = node;
    if (node && streamRef.current && node.srcObject !== streamRef.current) {
      node.srcObject = streamRef.current;
    }
  }, []);

  const capturePhoto = () => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
      setError('The camera is not ready yet. Please wait for the preview to appear, then capture again.');
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      setError('The photo could not be captured in this browser. Please retry, or try another browser.');
      return;
    }
    // Flip horizontally to match mirror preview
    ctx.translate(canvas.width, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
    if (!dataUrl.startsWith('data:image/jpeg') || dataUrl.length < 1000) {
      setError('The captured photo looks blank. Please make sure your face is visible in the preview, then capture again.');
      return;
    }
    setError(null);
    setPhoto(dataUrl);
    stopCamera();
  };

  const retakePhoto = () => {
    setPhoto(null);
    void startCamera();
  };

  const confirmPhoto = () => {
    if (photo && photo.startsWith('data:image/jpeg')) {
      onCapture(photo);
    }
  };

  return (
    <div className="max-w-md mx-auto p-6 rounded-2xl glass-panel animate-fadeIn text-center border border-slate-800">
      <div className="flex justify-center mb-4">
        <div className="p-3 bg-indigo-500/10 text-indigo-400 rounded-full">
          <Shield size={32} />
        </div>
      </div>

      <h2 className="text-xl font-semibold mb-2">Identity Verification</h2>
      <p className="text-sm text-slate-400 mb-6">
        Hi {candidateName}, please take a quick selfie to verify your identity before we begin the audio interview.
      </p>

      {error && !photo ? (
        <div role="alert" className="p-4 mb-6 rounded-lg bg-red-500/10 border border-red-500/20 text-red-400 text-sm">
          {error}
          <button
            type="button"
            onClick={() => void startCamera()}
            disabled={starting}
            className="mt-3 block w-full py-2 bg-red-500/20 hover:bg-red-500/30 transition text-white rounded-lg font-medium disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {starting ? 'Starting camera…' : 'Retry Camera Access'}
          </button>
        </div>
      ) : (
        <div className="relative aspect-video rounded-xl overflow-hidden bg-slate-950 mb-6 border border-slate-800 flex items-center justify-center">
          {!photo ? (
            <>
              {/* Circular guide overlay */}
              <div aria-hidden="true" className="absolute inset-0 border-4 border-dashed border-indigo-500/30 rounded-full m-8 pointer-events-none z-10 flex items-center justify-center">
                <div className="w-full h-full border border-indigo-500/10 rounded-full"></div>
              </div>
              <video
                ref={attachVideo}
                autoPlay
                playsInline
                muted
                aria-label="Camera preview for identity verification"
                onLoadedMetadata={() => setCameraReady(true)}
                onCanPlay={() => setCameraReady(true)}
                className="w-full h-full object-cover transform -scale-x-100"
              />
              {!cameraReady && (
                <p role="status" className="absolute bottom-3 left-0 right-0 text-xs text-slate-300">
                  Starting camera…
                </p>
              )}
            </>
          ) : (
            <img
              src={photo}
              alt="Captured verification selfie"
              className="w-full h-full object-cover"
            />
          )}
        </div>
      )}

      {!error && (
        <div className="flex justify-center gap-4">
          {!photo ? (
            <button
              type="button"
              onClick={capturePhoto}
              disabled={!cameraReady}
              className="flex items-center justify-center gap-2 px-6 py-3 bg-indigo-600 hover:bg-indigo-700 active:bg-indigo-800 transition text-white rounded-xl font-medium w-full disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Camera size={18} aria-hidden="true" />
              {cameraReady ? 'Capture Verification Photo' : 'Waiting for camera…'}
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={retakePhoto}
                className="flex items-center justify-center gap-2 px-4 py-3 bg-slate-800 hover:bg-slate-700 transition text-slate-300 rounded-xl font-medium w-1/2"
              >
                <RefreshCw size={18} aria-hidden="true" />
                Retake
              </button>
              <button
                type="button"
                onClick={confirmPhoto}
                className="flex items-center justify-center gap-2 px-4 py-3 bg-emerald-600 hover:bg-emerald-700 transition text-white rounded-xl font-medium w-1/2"
              >
                <CheckCircle size={18} aria-hidden="true" />
                Confirm &amp; Start
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
};
