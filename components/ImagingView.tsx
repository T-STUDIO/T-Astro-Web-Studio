
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { CelestialObject, LocationData, PlateSolverType, LocalSolverSettings } from '../types';
import { useTranslation } from '../contexts/LanguageContext';
import { Button } from './Button';
import { ZoomInIcon } from './icons/ZoomInIcon';
import { ZoomOutIcon } from './icons/ZoomOutIcon';
import { ResetIcon } from './icons/ResetIcon';
import { SaveIcon } from './icons/SaveIcon';
import { ChevronUpIcon } from './icons/ChevronUpIcon';
import { ChevronDownIcon } from './icons/ChevronDownIcon';
import { ListIcon } from './icons/ListIcon'; 
import { CloseIcon } from './icons/CloseIcon';
import { HistogramIcon } from './icons/HistogramIcon';
import { solveImageAstrometryNet, solveImageLocal, CalibrationData, SolverAnnotation } from '../services/plateSolvingService';
import { calculateLST, hmsToDegrees, dmsToDegrees, raDecToAzAlt, calculateTransitTime, decimalToSexagesimal, pixelToWcs, projectWcsToPixel } from '../utils/coords';
import { exportFITS, exportTIFF, exportJPEG, exportPNG, RawExportData, HistogramExportParams } from '../utils/imageExporter';
import { MetadataViewer } from './MetadataViewer';
import { CelestialObjectHUD } from './CelestialObjectHUD';
import * as AstroService from '../services/AstroService';
import { CELESTIAL_OBJECTS, CONSTELLATIONS, NGC_TO_MESSIER } from '../constants';
import { EXTENDED_DSO_CATALOG } from '../utils/dsoCatalog';

interface ImagingViewProps {
  isCapturing: boolean;
  captureProgress: { count: number, total: number };
  selectedObject: CelestialObject | null;
  onSelectObject: (object: CelestialObject | null) => void;
  onCenter?: (object: CelestialObject) => void;
  onShowInfo: (objectName: string) => void;
  location?: LocationData | null;
  localTime?: Date | null;
  isLiveViewActive?: boolean;
  isVideoMode?: boolean; 
  isPreviewLoading?: boolean; 
  externalImage?: string | null; 
  externalMetadata?: Record<string, any> | null;
  apiKey?: string;
  onApiKeyChange?: (key: string) => void;
  plateSolverType?: PlateSolverType;
  localSolverSettings?: LocalSolverSettings;
  colorBalance?: { r: number, g: number, b: number };
  externalImageFormat?: string;
  isMini?: boolean; 
  onStopStream?: () => void;
}

interface HistogramStats {
    r: number[];
    g: number[];
    b: number[];
    max: number;
}

interface HitRegion {
    x: number;
    y: number;
    r: number;
    obj: CelestialObject;
}

const getDistance = (touch1: React.Touch, touch2: React.Touch) => {
    return Math.hypot(touch1.clientX - touch2.clientX, touch1.clientY - touch2.clientY);
};

export const ImagingView: React.FC<ImagingViewProps> = ({ 
    isCapturing, 
    captureProgress, 
    selectedObject, 
    onSelectObject,
    onCenter,
    onShowInfo, 
    location,
    localTime,
    isLiveViewActive,
    isVideoMode = false,
    isPreviewLoading = false,
    externalImage,
    externalMetadata,
    apiKey = '',
    onApiKeyChange,
    plateSolverType = 'Remote',
    localSolverSettings = { host: 'localhost', port: 6000 },
    colorBalance = { r: 128, g: 128, b: 128 },
    externalImageFormat,
    isMini = false,
    onStopStream
}) => {
  const { t, language } = useTranslation();
  
  const [showAnnotations, setShowAnnotations] = useState(false); 
  const [wcsStatus, setWcsStatus] = useState<'Idle' | 'Solving' | 'Success' | 'Failed'>('Idle');
  const [solvingProgress, setSolvingProgress] = useState('');
  
  const solveAbortControllerRef = useRef<AbortController | null>(null);

  const isSolveSuccessRef = useRef(false);
  const prevSelectedObjectNameRef = useRef<string | null>(null);

  useEffect(() => {
    if (selectedObject) {
      if (prevSelectedObjectNameRef.current !== selectedObject.name) {
        isSolveSuccessRef.current = false;
        prevSelectedObjectNameRef.current = selectedObject.name;
      }
    } else {
      prevSelectedObjectNameRef.current = null;
      isSolveSuccessRef.current = false;
    }
  }, [selectedObject]);

  const calculateCameraFov = (): number => {
    try {
      const activeCam = AstroService.getActiveCamera();
      const rawParams = AstroService.getCameraParams();
      const params = rawParams ? { ...rawParams } : { width: 0, height: 0, pixelSize: 0 };
      
      let focalLength = 0;
      if (activeCam) {
        focalLength = AstroService.getNumericValue(activeCam, 'TELESCOPE_TYPE', 'TELESCOPE_FOCAL_LENGTH') || 
                      AstroService.getNumericValue(activeCam, 'TELESCOPE_INFO', 'TELESCOPE_FOCAL_LENGTH') ||
                      AstroService.getNumericValue(activeCam, 'FocalLength', 'FocalLength') || 0;
      }
      
      if (focalLength === 0) {
        const activeMount = (AstroService as any).getActiveMount?.();
        if (activeMount) {
          focalLength = AstroService.getNumericValue(activeMount, 'TELESCOPE_TYPE', 'TELESCOPE_FOCAL_LENGTH') || 
                        AstroService.getNumericValue(activeMount, 'TELESCOPE_INFO', 'TELESCOPE_FOCAL_LENGTH') ||
                        AstroService.getNumericValue(activeMount, 'FocalLength', 'FocalLength') || 0;
        }
      }

      if (focalLength === 0 && typeof window !== 'undefined') {
        const savedFocal = localStorage.getItem('planetarium_manual_focal_length');
        if (savedFocal) focalLength = parseFloat(savedFocal) || 0;
      }

      if (focalLength === 0) focalLength = 180;

      let width = params.width > 0 ? params.width : 4656;
      let height = params.height > 0 ? params.height : 3520;
      let pixelSize = params.pixelSize > 0 ? params.pixelSize : 3.8;

      if (activeCam && typeof window !== 'undefined') {
        try {
          const savedParams = localStorage.getItem('planetarium_camera_params');
          if (savedParams) {
            const parsed = JSON.parse(savedParams);
            if (parsed[activeCam]) {
              const cp = parsed[activeCam];
              if (cp.width) width = cp.width;
              if (cp.height) height = cp.height;
              if (cp.pixelSize) pixelSize = cp.pixelSize;
            }
          }
        } catch (e) {}
      }

      const sw = width * (pixelSize / 1000.0);
      const sh = height * (pixelSize / 1000.0);
      const fovWDeg = (sw / focalLength) * (180.0 / Math.PI);
      const fovHDeg = (sh / focalLength) * (180.0 / Math.PI);
      return Math.max(fovWDeg, fovHDeg);
    } catch (e) {
      return 1.5;
    }
  };

  useEffect(() => {
      return () => {
          if (solveAbortControllerRef.current) {
              solveAbortControllerRef.current.abort();
          }
      };
  }, []);

  const [loadedImage, setLoadedImage] = useState<string | null>(null);
  const [loadedImageName, setLoadedImageName] = useState<string | null>(null);
  const [lastSafeImage, setLastSafeImage] = useState<string | null>(null); 
  
  const [imageDimensions, setImageDimensions] = useState<{width: number, height: number} | null>(null);
  const [exifBinary, setExifBinary] = useState<string | null>(null);
  const [parsedExif, setParsedExif] = useState<any | null>(null);
  const [localFitsHeaders, setLocalFitsHeaders] = useState<Record<string, any> | null>(null);
  const [showMetadataModal, setShowMetadataModal] = useState(false);
  const [showSaveMenu, setShowSaveMenu] = useState(false);

  const [solvedCalibration, setSolvedCalibration] = useState<CalibrationData | null>(null);
  const [nativeAnnotations, setNativeAnnotations] = useState<SolverAnnotation[]>([]);
  const [solverImageDimensions, setSolverImageDimensions] = useState<{width: number, height: number} | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  
  const [zoom, setZoom] = useState(1.0);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [flipH, setFlipH] = useState(false);
  const [flipV, setFlipV] = useState(false); 
  const [swapRB, setSwapRB] = useState(false); 

  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const [startClickTime, setStartClickTime] = useState(0);
  const [cursor, setCursor] = useState('default');
  
  const lastPinchDist = useRef<number | null>(null);
  const hasFitImageRef = useRef<{w: number, h: number} | null>(null);
  const [showHistogram, setShowHistogram] = useState(false);
  const [histogramData, setHistogramData] = useState<HistogramStats | null>(null);
  const [bitDepth, setBitDepth] = useState(8);
  const lastHistogramUpdateRef = useRef<number>(0);
  const [blackPoint, setBlackPoint] = useState(0);
  const [midPoint, setMidPoint] = useState(1.0);
  const [whitePoint, setWhitePoint] = useState(255);
  const [restoredColorBalance, setRestoredColorBalance] = useState<{ r: number, g: number, b: number } | null>(null);
  const effectiveColorBalance = restoredColorBalance ?? colorBalance;
  const [debayerPattern, setDebayerPattern] = useState<string>('Auto');
  const [isPanelCollapsed, setIsPanelCollapsed] = useState(true); 
  const [isHudOpen, setIsHudOpen] = useState(false);
  const [decodeError, setDecodeError] = useState(false);

  const [imageTick, setImageTick] = useState(0);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const lastDrawableRef = useRef<CanvasImageSource | null>(null);
  const lastRawFrameRef = useRef<{ sourceBuffer: Uint8ClampedArray; width: number; height: number } | null>(null);
  const cachedRawChannelsRef = useRef<{ ch0: Float32Array; ch1: Float32Array | null; ch2: Float32Array | null; width: number; height: number; bpp: number } | null>(null);
  const originalImageRef = useRef<HTMLImageElement | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const hitRegions = useRef<HitRegion[]>([]);

  const effLocation = location || { latitude: 35.6, longitude: 139.6 };
  const effTime = localTime || new Date();

  const resetImagingData = useCallback(() => {
    setLoadedImage(null);
    setLoadedImageName(null);
    setLastSafeImage(null);
    setWcsStatus('Idle');
    setSolvingProgress('');
    setSolvedCalibration(null);
    setNativeAnnotations([]);
    setSolverImageDimensions(null);
    setHistogramData(null);
    setParsedExif(null);
    setLocalFitsHeaders(null);
    setExifBinary(null);
    setImageDimensions(null);
    setDecodeError(false);
    setRestoredColorBalance(null);
    hasFitImageRef.current = null;
    cachedRawChannelsRef.current = null;
    
    if (canvasRef.current) {
        const ctx = canvasRef.current.getContext('2d');
        ctx?.clearRect(0, 0, canvasRef.current.width, canvasRef.current.height);
    }
  }, []);

  useEffect(() => {
      setRestoredColorBalance(null);
  }, [colorBalance.r, colorBalance.g, colorBalance.b]);

  const resolveFitsBitDepth = useCallback((rawFits?: any): number => {
      if (rawFits && rawFits.bpp) {
          return rawFits.bpp;
      }
      if (localFitsHeaders && (localFitsHeaders.BITPIX || localFitsHeaders.BPP || localFitsHeaders.bitpix)) {
          const bp = Math.abs(parseInt(localFitsHeaders.BITPIX || localFitsHeaders.BPP || localFitsHeaders.bitpix, 10));
          if (bp === 8 || bp === 16 || bp === 32) return bp;
      }
      if (externalMetadata && (externalMetadata.BITPIX || externalMetadata.BPP || externalMetadata.bitpix || externalMetadata.bpp)) {
          const bp = Math.abs(parseInt(externalMetadata.BITPIX || externalMetadata.BPP || externalMetadata.bitpix || externalMetadata.bpp, 10));
          if (bp === 8 || bp === 16 || bp === 32) return bp;
      }
      if (loadedImageName) {
          const ext = loadedImageName.split('.').pop()?.toLowerCase();
          if (ext === 'fits' || ext === 'fit' || ext === 'fts' || ext === 'tiff' || ext === 'tif') {
              return 16;
          }
      }
      return 16;
  }, [localFitsHeaders, externalMetadata, loadedImageName]);

  const lastActiveRef = useRef(false);
  useEffect(() => {
      const isAnyActive = isCapturing || isLiveViewActive || isVideoMode || isPreviewLoading;
      if ((isAnyActive && !lastActiveRef.current) || (isAnyActive && !externalImage)) {
          resetImagingData();
      }
      lastActiveRef.current = isAnyActive;
  }, [isCapturing, isLiveViewActive, isVideoMode, isPreviewLoading, externalImage, resetImagingData]);

  const lastProcessedFitsRef = useRef<any>(null);
  useEffect(() => {
      const rawFitsData = localFitsHeaders?.rawFitsData || externalMetadata?.rawFitsData;
      let bpp = 8;
      if (rawFitsData && rawFitsData.bpp) {
          bpp = rawFitsData.bpp;
      } else if (localFitsHeaders && (localFitsHeaders.BITPIX || localFitsHeaders.BPP || localFitsHeaders.bitpix)) {
          const bp = Math.abs(parseInt(localFitsHeaders.BITPIX || localFitsHeaders.BPP || localFitsHeaders.bitpix, 10));
          if (bp === 8 || bp === 16 || bp === 32) bpp = bp;
      } else if (externalMetadata && (externalMetadata.BITPIX || externalMetadata.BPP || externalMetadata.bitpix || externalMetadata.bpp)) {
          const bp = Math.abs(parseInt(externalMetadata.BITPIX || externalMetadata.BPP || externalMetadata.bitpix || externalMetadata.bpp, 10));
          if (bp === 8 || bp === 16 || bp === 32) bpp = bp;
      } else if (loadedImageName) {
          const ext = loadedImageName.split('.').pop()?.toLowerCase();
          if (ext === 'fits' || ext === 'fit' || ext === 'fts' || ext === 'tiff' || ext === 'tif') {
              bpp = 16;
          }
      }
      setBitDepth(bpp);
      const maxVal = bpp <= 8 ? 255 : 65535;

      if (rawFitsData && rawFitsData !== lastProcessedFitsRef.current) {
          lastProcessedFitsRef.current = rawFitsData;
          const hdr = localFitsHeaders?.rawFitsData ? localFitsHeaders : (externalMetadata?.rawFitsData ? externalMetadata : (localFitsHeaders || externalMetadata));
          const hBlk = hdr?.HISTBLK !== undefined ? Number(hdr.HISTBLK) : NaN;
          const hWht = hdr?.HISTWHT !== undefined ? Number(hdr.HISTWHT) : NaN;
          const hGam = hdr?.HISTGAM !== undefined ? Number(hdr.HISTGAM) : NaN;
          const hR = hdr?.COLBALR !== undefined ? Number(hdr.COLBALR) : NaN;
          const hG = hdr?.COLBALG !== undefined ? Number(hdr.COLBALG) : NaN;
          const hB = hdr?.COLBALB !== undefined ? Number(hdr.COLBALB) : NaN;
          if (Number.isFinite(hR) && Number.isFinite(hG) && Number.isFinite(hB)) {
              setRestoredColorBalance({ r: hR, g: hG, b: hB });
          } else {
              setRestoredColorBalance(null);
          }
          if (Number.isFinite(hBlk) && Number.isFinite(hWht) && Number.isFinite(hGam)) {
              setBlackPoint(Math.max(0, Math.min(maxVal, Math.floor(hBlk))));
              setWhitePoint(Math.max(0, Math.min(maxVal, Math.ceil(hWht))));
              setMidPoint(Math.max(0.1, Math.min(3.0, hGam)));
          } else if (rawFitsData.ch0) {
              const { ch0, width, height } = rawFitsData;
              const len = width * height;
              const sampleStep = len > 500000 ? 10 : 1;
              const samples: number[] = [];
              for (let i = 0; i < len; i += sampleStep) {
                  samples.push(ch0[i]);
              }
              samples.sort((a, b) => a - b);
              const p01 = samples[Math.floor(samples.length * 0.01)] || 0;
              const p99 = samples[Math.floor(samples.length * 0.99)] || maxVal;
              setBlackPoint(Math.max(0, Math.floor(p01)));
              setWhitePoint(Math.min(maxVal, Math.ceil(p99)));
              setMidPoint(1.0);
          }
      } else {
          setBlackPoint(prev => Math.min(prev, maxVal));
          setWhitePoint(prev => (prev === 0 || prev === 65535 || prev === 255) ? maxVal : Math.min(prev, maxVal));
      }
  }, [localFitsHeaders, externalMetadata, loadedImageName]);

  const fitImageToScreen = useCallback((imgW: number, imgH: number) => {
      if (containerRef.current) {
          const { clientWidth: cw, clientHeight: ch } = containerRef.current;
          if (cw > 0 && ch > 0 && imgW > 0 && imgH > 0) {
              const scale = Math.min(cw / imgW, ch / imgH) * 0.95; 
              setZoom(scale);
              const scaledW = imgW * scale; const scaledH = imgH * scale;
              setPan({ x: (cw - scaledW) / 2, y: (ch - scaledH) / 2 });
              hasFitImageRef.current = { w: imgW, h: imgH };
          }
      }
  }, []);

  const drawOverlays = useCallback((ctx: CanvasRenderingContext2D, width: number, height: number) => {
      hitRegions.current = []; 
      if (!showAnnotations) return;
      
      // 1. Draw Native Object Annotations
      if (nativeAnnotations.length > 0) {
          const solverW = solverImageDimensions?.width || width;
          const solverH = solverImageDimensions?.height || height;
          const scaleX = width / solverW; const scaleY = height / solverH;
          ctx.save();
          ctx.strokeStyle = '#00ff00'; ctx.fillStyle = '#00ff00'; ctx.font = 'bold 14px sans-serif';
          ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.lineWidth = 2;
          nativeAnnotations.forEach(anno => {
              const x = anno.x * scaleX; const y = anno.y * scaleY; const r = (anno.radius || 10) * scaleX;
              ctx.beginPath(); ctx.arc(x, y, r + 5, 0, Math.PI * 2); ctx.stroke();
              if (anno.names && anno.names.length > 0) {
                  ctx.shadowColor = "black"; ctx.shadowBlur = 4; ctx.fillText(anno.names.join(', '), x + r + 8, y); ctx.shadowBlur = 0;
                  hitRegions.current.push({ x, y, r: Math.max(r, 30), obj: { id: `anno_${anno.names[0]}`, name: anno.names[0], nameJa: anno.names[0], type: 'Star', ra: '', dec: '', magnitude: 0 } });
              }
          });
          ctx.restore();
      }

      // 2. Draw Constellation lines & names under successful WCS Calibration
      if (solvedCalibration) {
          const starPosMap = new Map<string, { ra: number; dec: number }>();
          CELESTIAL_OBJECTS.forEach(obj => {
              if (obj.type === 'Star') {
                  const raDeg = hmsToDegrees(obj.ra);
                  const decDeg = dmsToDegrees(obj.dec);
                  starPosMap.set(obj.id, { ra: raDeg, dec: decDeg });
              }
          });

          const solverW = solverImageDimensions?.width || width;
          const solverH = solverImageDimensions?.height || height;
          const scaleX = width / solverW;
          const scaleY = height / solverH;

          ctx.save();
          
          // Draw lines
          ctx.strokeStyle = 'rgba(34, 211, 238, 0.55)';
          ctx.lineWidth = 1.5;
          ctx.beginPath();

          CONSTELLATIONS.forEach(c => {
              c.lines.forEach(line => {
                  const s1 = starPosMap.get(line.from);
                  const s2 = starPosMap.get(line.to);
                  if (s1 && s2) {
                      const p1_orig = projectWcsToPixel(s1.ra, s1.dec, solvedCalibration, solverW, solverH);
                      const p2_orig = projectWcsToPixel(s2.ra, s2.dec, solvedCalibration, solverW, solverH);
                      if (p1_orig && p2_orig) {
                          const p1 = { x: p1_orig.x * scaleX, y: p1_orig.y * scaleY };
                          const p2 = { x: p2_orig.x * scaleX, y: p2_orig.y * scaleY };
                          
                          const margin = 200;
                          const inBounds = (p: any) => p.x >= -margin && p.x <= width + margin && p.y >= -margin && p.y <= height + margin;
                          if (inBounds(p1) && inBounds(p2)) {
                              ctx.moveTo(p1.x, p1.y);
                              ctx.lineTo(p2.x, p2.y);
                          }
                      }
                  }
              });
          });
          ctx.stroke();

          // Draw names
          CONSTELLATIONS.forEach(c => {
              let sumX = 0;
              let sumY = 0;
              let count = 0;
              const processedStarIds = new Set<string>();
              c.lines.forEach(line => {
                  processedStarIds.add(line.from);
                  processedStarIds.add(line.to);
              });

              processedStarIds.forEach(starId => {
                  const s = starPosMap.get(starId);
                  if (s) {
                      const p_orig = projectWcsToPixel(s.ra, s.dec, solvedCalibration, solverW, solverH);
                      if (p_orig) {
                          const p = { x: p_orig.x * scaleX, y: p_orig.y * scaleY };
                          if (p.x >= 0 && p.x <= width && p.y >= 0 && p.y <= height) {
                              sumX += p.x;
                              sumY += p.y;
                              count++;
                          }
                      }
                  }
              });

              if (count >= 2) {
                  const centerX = sumX / count;
                  const centerY = sumY / count;
                  const name = language === 'ja' ? c.nameJa : c.name;
                  ctx.save();
                  ctx.font = 'bold 12px sans-serif';
                  ctx.textAlign = 'center';
                  ctx.textBaseline = 'middle';
                  ctx.shadowColor = 'black';
                  ctx.shadowBlur = 4;
                  ctx.fillStyle = 'rgba(34, 211, 238, 0.85)';
                  ctx.fillText(name, centerX, centerY);
                  ctx.restore();
              }
          });

          ctx.restore();
      }
  }, [showAnnotations, nativeAnnotations, solverImageDimensions, solvedCalibration, language]);

    const applyLutAndDraw = useCallback((ctx: CanvasRenderingContext2D, width: number, height: number, overrideRawFits?: any) => {
        const rMult = effectiveColorBalance.r / 128; const gMult = effectiveColorBalance.g / 128; const bMult = effectiveColorBalance.b / 128;
        const len = width * height;

        let currentCache = cachedRawChannelsRef.current;
        if (overrideRawFits && overrideRawFits.ch0 && overrideRawFits.ch0.length === len) {
            cachedRawChannelsRef.current = {
                ch0: overrideRawFits.ch0,
                ch1: overrideRawFits.ch1,
                ch2: overrideRawFits.ch2,
                width,
                height,
                bpp: resolveFitsBitDepth(overrideRawFits)
            };
            currentCache = cachedRawChannelsRef.current;
        }

        if (!currentCache) {
            let bpp = 8;
            if (localFitsHeaders && (localFitsHeaders.BITPIX || localFitsHeaders.BPP || localFitsHeaders.bitpix)) {
                const bp = Math.abs(parseInt(localFitsHeaders.BITPIX || localFitsHeaders.BPP || localFitsHeaders.bitpix, 10));
                if (bp === 8 || bp === 16 || bp === 32) bpp = bp;
            } else if (externalMetadata && (externalMetadata.BITPIX || externalMetadata.BPP || externalMetadata.bitpix || externalMetadata.bpp)) {
                const bp = Math.abs(parseInt(externalMetadata.BITPIX || externalMetadata.BPP || externalMetadata.bitpix || externalMetadata.bpp, 10));
                if (bp === 8 || bp === 16 || bp === 32) bpp = bp;
            } else if (loadedImageName) {
                const ext = loadedImageName.split('.').pop()?.toLowerCase();
                if (ext === 'fits' || ext === 'fit' || ext === 'fts' || ext === 'tiff' || ext === 'tif') {
                    bpp = 16;
                }
            }
            if (lastDrawableRef.current) {
                ctx.drawImage(lastDrawableRef.current, 0, 0, width, height);
            } else if (lastRawFrameRef.current) {
                const rawImgData = new ImageData(lastRawFrameRef.current.sourceBuffer, width, height);
                ctx.putImageData(rawImgData, 0, 0);
            }
            const tempImgData = ctx.getImageData(0, 0, width, height);
            const data = tempImgData.data;
            const ch0 = new Float32Array(len);
            const ch1 = new Float32Array(len);
            const ch2 = new Float32Array(len);
            for (let i = 0; i < len; i++) {
                const srcR = swapRB ? data[i * 4 + 2] : data[i * 4];
                const srcG = data[i * 4 + 1];
                const srcB = swapRB ? data[i * 4] : data[i * 4 + 2];
                ch0[i] = srcR;
                ch1[i] = srcG;
                ch2[i] = srcB;
            }
            cachedRawChannelsRef.current = { ch0, ch1, ch2, width, height, bpp };
            currentCache = cachedRawChannelsRef.current;
        }

        const bpp = currentCache.bpp;
        const maxVal = bpp <= 8 ? 255 : 65535;
        const ch0 = currentCache.ch0;
        const ch1 = currentCache.ch1;
        const ch2 = currentCache.ch2;

        const range = (whitePoint - blackPoint) || 1;
        const invRange = 1.0 / range;
        const invMid = 1.0 / midPoint;

        if (showHistogram) {
            const baseHistR = new Array(256).fill(0);
            const baseHistG = new Array(256).fill(0);
            const baseHistB = new Array(256).fill(0);
            const histStep = len > 1000000 ? 16 : 4;
            for (let i = 0; i < len; i += histStep) {
                const rv = ch0[i] * rMult;
                const gv = (ch1 ? ch1[i] : ch0[i]) * gMult;
                const bv = (ch2 ? ch2[i] : ch0[i]) * bMult;
                const idxR = Math.min(255, Math.max(0, (rv / maxVal) * 255)) | 0;
                const idxG = Math.min(255, Math.max(0, (gv / maxVal) * 255)) | 0;
                const idxB = Math.min(255, Math.max(0, (bv / maxVal) * 255)) | 0;
                baseHistR[idxR]++;
                baseHistG[idxG]++;
                baseHistB[idxB]++;
            }

            const histSize = 256;
            const histR = new Array(histSize).fill(0);
            const histG = new Array(histSize).fill(0);
            const histB = new Array(histSize).fill(0);

            for (let x = 0; x < histSize; x++) {
                const norm = Math.pow(x / 255, midPoint);
                const v_orig = blackPoint + norm * range;
                const origIdx = (v_orig / maxVal) * 255;

                if (origIdx <= 0) {
                    histR[x] = baseHistR[0];
                    histG[x] = baseHistG[0];
                    histB[x] = baseHistB[0];
                } else if (origIdx >= 255) {
                    histR[x] = baseHistR[255];
                    histG[x] = baseHistG[255];
                    histB[x] = baseHistB[255];
                } else {
                    const idxFloor = origIdx | 0;
                    const idxCeil = Math.min(255, idxFloor + 1);
                    const frac = origIdx - idxFloor;

                    histR[x] = baseHistR[idxFloor] * (1 - frac) + baseHistR[idxCeil] * frac;
                    histG[x] = baseHistG[idxFloor] * (1 - frac) + baseHistG[idxCeil] * frac;
                    histB[x] = baseHistB[idxFloor] * (1 - frac) + baseHistB[idxCeil] * frac;
                }
            }

            let max = 1;
            for (let i = 0; i < histSize; i++) {
                if (histR[i] > max) max = histR[i];
                if (histG[i] > max) max = histG[i];
                if (histB[i] > max) max = histB[i];
            }
            setHistogramData({ r: histR, g: histG, b: histB, max });
        }

        const outData = new Uint8ClampedArray(len * 4);
        for (let i = 0; i < len; i++) {
            const rv = ch0[i] * rMult;
            const gv = (ch1 ? ch1[i] : ch0[i]) * gMult;
            const bv = (ch2 ? ch2[i] : ch0[i]) * bMult;
            
            const nR = rv <= blackPoint ? 0 : (rv >= whitePoint ? 1 : (rv - blackPoint) * invRange);
            const nG = gv <= blackPoint ? 0 : (gv >= whitePoint ? 1 : (gv - blackPoint) * invRange);
            const nB = bv <= blackPoint ? 0 : (bv >= whitePoint ? 1 : (bv - blackPoint) * invRange);

            const r8 = Math.min(255, Math.max(0, Math.pow(nR, invMid) * 255)) | 0;
            const g8 = Math.min(255, Math.max(0, Math.pow(nG, invMid) * 255)) | 0;
            const b8 = Math.min(255, Math.max(0, Math.pow(nB, invMid) * 255)) | 0;

            outData[i * 4] = r8;
            outData[i * 4 + 1] = g8;
            outData[i * 4 + 2] = b8;
            outData[i * 4 + 3] = 255;
        }
        const outImgData = new ImageData(outData, width, height);
        ctx.putImageData(outImgData, 0, 0);
        drawOverlays(ctx, width, height);
    }, [blackPoint, whitePoint, midPoint, effectiveColorBalance, showAnnotations, drawOverlays, swapRB, showHistogram, localFitsHeaders, externalMetadata, loadedImageName, resolveFitsBitDepth]);

    const buildCleanCanvas = useCallback((): HTMLCanvasElement | null => {
        const cache = cachedRawChannelsRef.current;
        if (!cache || !cache.ch0 || cache.width <= 0 || cache.height <= 0) {
            return canvasRef.current;
        }
        const { ch0, ch1, ch2, width, height } = cache;
        const len = width * height;
        const cleanCanvas = document.createElement('canvas');
        cleanCanvas.width = width;
        cleanCanvas.height = height;
        const ctx = cleanCanvas.getContext('2d');
        if (!ctx) return null;

        const rMult = effectiveColorBalance.r / 128;
        const gMult = effectiveColorBalance.g / 128;
        const bMult = effectiveColorBalance.b / 128;
        const range = (whitePoint - blackPoint) || 1;
        const invRange = 1.0 / range;
        const invMid = 1.0 / midPoint;
        const outData = new Uint8ClampedArray(len * 4);
        for (let i = 0; i < len; i++) {
            const rv = ch0[i] * rMult;
            const gv = (ch1 ? ch1[i] : ch0[i]) * gMult;
            const bv = (ch2 ? ch2[i] : ch0[i]) * bMult;

            const nR = rv <= blackPoint ? 0 : (rv >= whitePoint ? 1 : (rv - blackPoint) * invRange);
            const nG = gv <= blackPoint ? 0 : (gv >= whitePoint ? 1 : (gv - blackPoint) * invRange);
            const nB = bv <= blackPoint ? 0 : (bv >= whitePoint ? 1 : (bv - blackPoint) * invRange);

            outData[i * 4] = Math.min(255, Math.max(0, Math.pow(nR, invMid) * 255)) | 0;
            outData[i * 4 + 1] = Math.min(255, Math.max(0, Math.pow(nG, invMid) * 255)) | 0;
            outData[i * 4 + 2] = Math.min(255, Math.max(0, Math.pow(nB, invMid) * 255)) | 0;
            outData[i * 4 + 3] = 255;
        }
        ctx.putImageData(new ImageData(outData, width, height), 0, 0);
        return cleanCanvas;
    }, [blackPoint, whitePoint, midPoint, effectiveColorBalance]);

    const buildRawExportData = useCallback((): RawExportData | null => {
        const hdr = localFitsHeaders?.rawFitsData ? localFitsHeaders : (externalMetadata?.rawFitsData ? externalMetadata : null);
        const raw = hdr?.rawFitsData;
        if (!raw || !raw.ch0 || !raw.width || !raw.height) return null;
        const rawBitpix = raw.bitpix ?? (hdr?.BITPIX !== undefined ? parseInt(hdr.BITPIX, 10) : undefined);
        const bpp = resolveFitsBitDepth(raw);
        const bitpix = (rawBitpix === 8 || rawBitpix === 16 || rawBitpix === 32 || rawBitpix === -32)
            ? rawBitpix
            : (bpp <= 8 ? 8 : (bpp === 32 ? 32 : 16));
        const isRGB = raw.isRGB !== undefined ? !!raw.isRGB : Number(hdr?.NAXIS3) === 3;
        return {
            ch0: raw.ch0,
            ch1: raw.ch1 ?? null,
            ch2: raw.ch2 ?? null,
            width: raw.width,
            height: raw.height,
            bitpix,
            bpp,
            isRGB,
            minVal: raw.minVal,
            maxVal: raw.maxVal
        };
    }, [localFitsHeaders, externalMetadata, resolveFitsBitDepth]);

    const getHistogramExportParams = useCallback((): HistogramExportParams => ({
        blackPoint,
        whitePoint,
        midPoint,
        colorBalance: effectiveColorBalance
    }), [blackPoint, whitePoint, midPoint, effectiveColorBalance]);

  const renderRawFrame = useCallback((sourceBuffer: Uint8ClampedArray, width: number, height: number) => {
      if (!canvasRef.current || width <= 0 || height <= 0) return;
      const ctx = canvasRef.current.getContext('2d'); if (!ctx) return;
      
      // Save to cache
      lastRawFrameRef.current = { sourceBuffer, width, height };
      lastDrawableRef.current = null;

      const rawFitsData = externalMetadata?.rawFitsData;
      if (rawFitsData && rawFitsData.ch0 && rawFitsData.ch0.length === width * height) {
          cachedRawChannelsRef.current = {
              ch0: rawFitsData.ch0,
              ch1: rawFitsData.ch1,
              ch2: rawFitsData.ch2,
              width,
              height,
              bpp: resolveFitsBitDepth(rawFitsData)
          };
      } else {
          const len = width * height;
          const ch0 = new Float32Array(len);
          const ch1 = new Float32Array(len);
          const ch2 = new Float32Array(len);
          for (let i = 0; i < len; i++) {
              ch0[i] = swapRB ? sourceBuffer[i * 4 + 2] : sourceBuffer[i * 4];
              ch1[i] = sourceBuffer[i * 4 + 1];
              ch2[i] = swapRB ? sourceBuffer[i * 4] : sourceBuffer[i * 4 + 2];
          }
          cachedRawChannelsRef.current = {
              ch0,
              ch1,
              ch2,
              width,
              height,
              bpp: 8
          };
      }

      if (canvasRef.current.width !== width || canvasRef.current.height !== height) {
          canvasRef.current.width = width; canvasRef.current.height = height; setImageDimensions({ width, height });
          if (!hasFitImageRef.current || hasFitImageRef.current.w !== width || hasFitImageRef.current.h !== height) fitImageToScreen(width, height);
      }
      applyLutAndDraw(ctx, width, height, externalMetadata?.rawFitsData); setDecodeError(false);
  }, [applyLutAndDraw, fitImageToScreen, externalMetadata, swapRB, resolveFitsBitDepth]);

  const renderMjpegFrame = useCallback(async (blobOrUrl: Blob | string) => {
      if (!canvasRef.current) return;
      const drawToCanvas = (drawable: CanvasImageSource, w: number, h: number) => {
          if (!canvasRef.current || w === 0 || h === 0) return;
          const ctx = canvasRef.current.getContext('2d', { willReadFrequently: true }); if (!ctx) return;
          
          // Save to cache
          lastDrawableRef.current = drawable;
          lastRawFrameRef.current = null;

          const tempCanvas = document.createElement('canvas');
          tempCanvas.width = w;
          tempCanvas.height = h;
          const tempCtx = tempCanvas.getContext('2d');
          if (tempCtx) {
              tempCtx.drawImage(drawable, 0, 0, w, h);
              const imgData = tempCtx.getImageData(0, 0, w, h);
              const data = imgData.data;
              const len = w * h;
              const ch0 = new Float32Array(len);
              const ch1 = new Float32Array(len);
              const ch2 = new Float32Array(len);
              for (let i = 0; i < len; i++) {
                  ch0[i] = swapRB ? data[i * 4 + 2] : data[i * 4];
                  ch1[i] = data[i * 4 + 1];
                  ch2[i] = swapRB ? data[i * 4] : data[i * 4 + 2];
              }
              cachedRawChannelsRef.current = {
                  ch0,
                  ch1,
                  ch2,
                  width: w,
                  height: h,
                  bpp: 8
              };
          }

          if (canvasRef.current.width !== w || canvasRef.current.height !== h || !hasFitImageRef.current) {
              canvasRef.current.width = w; canvasRef.current.height = h; setImageDimensions({ width: w, height: h });
              if (!hasFitImageRef.current || hasFitImageRef.current.w !== w || hasFitImageRef.current.h !== h) fitImageToScreen(w, h);
          }
          ctx.drawImage(drawable, 0, 0, w, h); setDecodeError(false);
          try { 
              applyLutAndDraw(ctx, w, h, null); 
          } catch(e) { console.error("Apply LUT failed", e); }
      };

      // Skip redownloading if same string URL is already cached
      if (typeof blobOrUrl === 'string' && lastDrawableRef.current instanceof Image && lastDrawableRef.current.src === blobOrUrl) {
          drawToCanvas(lastDrawableRef.current, lastDrawableRef.current.naturalWidth || lastDrawableRef.current.width, lastDrawableRef.current.naturalHeight || lastDrawableRef.current.height);
          return;
      }

      const img = new Image(); 
      img.crossOrigin = "Anonymous";
      const url = blobOrUrl instanceof Blob ? URL.createObjectURL(blobOrUrl) : blobOrUrl;
      img.onload = () => { drawToCanvas(img, img.naturalWidth || img.width, img.naturalHeight || img.height); if (blobOrUrl instanceof Blob) URL.revokeObjectURL(url); };
      img.onerror = () => setDecodeError(true); img.src = url;
  }, [fitImageToScreen, applyLutAndDraw, swapRB]);

  const processImage = useCallback(() => {
      if (!canvasRef.current || !originalImageRef.current) return;
      const ctx = canvasRef.current.getContext('2d', { willReadFrequently: true }); if (!ctx) return;
      const img = originalImageRef.current;
      canvasRef.current.width = img.naturalWidth; canvasRef.current.height = img.naturalHeight;

      const rawFitsData = localFitsHeaders?.rawFitsData || externalMetadata?.rawFitsData;
      if (rawFitsData && rawFitsData.ch0 && rawFitsData.ch0.length === img.naturalWidth * img.naturalHeight) {
          cachedRawChannelsRef.current = {
              ch0: rawFitsData.ch0,
              ch1: rawFitsData.ch1,
              ch2: rawFitsData.ch2,
              width: img.naturalWidth,
              height: img.naturalHeight,
              bpp: resolveFitsBitDepth(rawFitsData)
          };
      } else {
          const tempCanvas = document.createElement('canvas');
          tempCanvas.width = img.naturalWidth;
          tempCanvas.height = img.naturalHeight;
          const tempCtx = tempCanvas.getContext('2d');
          if (tempCtx) {
              tempCtx.drawImage(img, 0, 0);
              const imgData = tempCtx.getImageData(0, 0, img.naturalWidth, img.naturalHeight);
              const data = imgData.data;
              const len = img.naturalWidth * img.naturalHeight;
              const ch0 = new Float32Array(len);
              const ch1 = new Float32Array(len);
              const ch2 = new Float32Array(len);
              for (let i = 0; i < len; i++) {
                  ch0[i] = swapRB ? data[i * 4 + 2] : data[i * 4];
                  ch1[i] = data[i * 4 + 1];
                  ch2[i] = swapRB ? data[i * 4] : data[i * 4 + 2];
              }
              cachedRawChannelsRef.current = {
                  ch0,
                  ch1,
                  ch2,
                  width: img.naturalWidth,
                  height: img.naturalHeight,
                  bpp: 8
              };
          }
      }

      ctx.drawImage(img, 0, 0); applyLutAndDraw(ctx, img.naturalWidth, img.naturalHeight, rawFitsData);
  }, [applyLutAndDraw, localFitsHeaders, externalMetadata, swapRB, resolveFitsBitDepth]);

  useEffect(() => {
      if (externalImage) setImageTick(t => t + 1);
  }, [externalImage]);

  // Effect 1: Handle image loading/download when a new frame is available or input changes
  useEffect(() => {
      if ((isCapturing || isLiveViewActive || isPreviewLoading) && !externalImage && !loadedImage) {
          if (canvasRef.current) canvasRef.current.getContext('2d')?.clearRect(0,0,canvasRef.current.width,canvasRef.current.height);
          lastDrawableRef.current = null;
          lastRawFrameRef.current = null;
          cachedRawChannelsRef.current = null;
          return;
      }
      if (externalImage) {
          setLastSafeImage(externalImage); 
          if (externalImage === 'raw-data-available' && externalMetadata?.rawBuffer) {
              renderRawFrame(externalMetadata.rawBuffer, externalMetadata.rawWidth, externalMetadata.rawHeight);
          } else {
              renderMjpegFrame(externalImage);
          }
      } else if (loadedImage) {
          processImage();
      }
  }, [externalImage, externalMetadata, imageTick, loadedImage]);

  // Effect 2: Handle local LUT/contrast updates instantly from slider parameters using our cached data
  useEffect(() => {
      if (!canvasRef.current) return;
      const ctx = canvasRef.current.getContext('2d', { willReadFrequently: true }); if (!ctx) return;

      const cache = cachedRawChannelsRef.current;
      if (cache) {
          applyLutAndDraw(ctx, cache.width, cache.height, externalMetadata?.rawFitsData || localFitsHeaders?.rawFitsData);
      } else if (lastRawFrameRef.current) {
          const { sourceBuffer, width, height } = lastRawFrameRef.current;
          applyLutAndDraw(ctx, width, height, externalMetadata?.rawFitsData || localFitsHeaders?.rawFitsData);
      } else if (lastDrawableRef.current) {
          const drawable = lastDrawableRef.current;
          const w = drawable instanceof HTMLVideoElement ? drawable.videoWidth : (drawable as HTMLImageElement).naturalWidth || (drawable as HTMLImageElement).width;
          const h = drawable instanceof HTMLVideoElement ? drawable.videoHeight : (drawable as HTMLImageElement).naturalHeight || (drawable as HTMLImageElement).height;
          if (w > 0 && h > 0) {
              ctx.drawImage(drawable, 0, 0, w, h);
              try {
                  applyLutAndDraw(ctx, w, h, null);
              } catch (e) {
                  console.error("Apply LUT on adjustment failed", e);
              }
          }
      } else if (originalImageRef.current) {
          const img = originalImageRef.current;
          ctx.drawImage(img, 0, 0);
          applyLutAndDraw(ctx, img.naturalWidth, img.naturalHeight, externalMetadata?.rawFitsData || localFitsHeaders?.rawFitsData);
      }
  }, [blackPoint, whitePoint, midPoint, effectiveColorBalance, showAnnotations, swapRB, applyLutAndDraw, externalMetadata, localFitsHeaders]);

  useEffect(() => {
      if (!loadedImage || loadedImage === 'raw-data-available') return;
      const img = new Image(); img.crossOrigin = "Anonymous"; img.src = loadedImage;
      img.onload = () => { originalImageRef.current = img; setImageDimensions({ width: img.naturalWidth, height: img.naturalHeight }); fitImageToScreen(img.naturalWidth, img.naturalHeight); processImage(); };
  }, [loadedImage, processImage, fitImageToScreen]);

  const selectedObjectData = useMemo(() => {
      if (!selectedObject) return null;
      const lst = calculateLST(effLocation.longitude, effTime);
      const ra = hmsToDegrees(selectedObject.ra); const dec = dmsToDegrees(selectedObject.dec);
      const { alt, az } = raDecToAzAlt(ra, dec, effLocation.latitude, lst);
      return { type: selectedObject.type, magnitude: selectedObject.magnitude, ra: selectedObject.ra, dec: selectedObject.dec, az: az.toFixed(1), alt: alt.toFixed(1), transit: calculateTransitTime(ra, effLocation.longitude), isRising: alt > 0 };
  }, [selectedObject, effLocation, effTime]);

  const displayHistogram = useMemo(() => {
      if (!histogramData) return null;
      const r256 = new Array(256).fill(0);
      const g256 = new Array(256).fill(0);
      const b256 = new Array(256).fill(0);
      
      const srcLen = histogramData.r.length;
      if (srcLen === 256) {
          for (let i = 0; i < 256; i++) {
              r256[i] = histogramData.r[i];
              g256[i] = histogramData.g[i];
              b256[i] = histogramData.b[i];
          }
      } else {
          for (let i = 0; i < srcLen; i++) {
              const destIdx = Math.floor((i / srcLen) * 256);
              if (destIdx >= 0 && destIdx < 256) {
                  r256[destIdx] += histogramData.r[i];
                  g256[destIdx] += histogramData.g[i];
                  b256[destIdx] += histogramData.b[i];
              }
          }
      }
      let max = 1;
      for (let i = 1; i < 255; i++) {
          if (r256[i] > max) max = r256[i];
          if (g256[i] > max) max = g256[i];
          if (b256[i] > max) max = b256[i];
      }
      return { r: r256, g: g256, b: b256, max };
  }, [histogramData]);

  const handleAutoStretch = () => {
      const cache = cachedRawChannelsRef.current;
      const rawFitsData = localFitsHeaders?.rawFitsData || externalMetadata?.rawFitsData;
      let bpp = 8;
      if (cache) {
          bpp = cache.bpp;
      } else if (rawFitsData && rawFitsData.bpp) {
          bpp = rawFitsData.bpp;
      } else if (localFitsHeaders && (localFitsHeaders.BITPIX || localFitsHeaders.BPP || localFitsHeaders.bitpix)) {
          const bp = Math.abs(parseInt(localFitsHeaders.BITPIX || localFitsHeaders.BPP || localFitsHeaders.bitpix, 10));
          if (bp === 8 || bp === 16 || bp === 32) bpp = bp;
      } else if (externalMetadata && (externalMetadata.BITPIX || externalMetadata.BPP || externalMetadata.bitpix || externalMetadata.bpp)) {
          const bp = Math.abs(parseInt(externalMetadata.BITPIX || externalMetadata.BPP || externalMetadata.bitpix || externalMetadata.bpp, 10));
          if (bp === 8 || bp === 16 || bp === 32) bpp = bp;
      } else if (loadedImageName) {
          const ext = loadedImageName.split('.').pop()?.toLowerCase();
          if (ext === 'fits' || ext === 'fit' || ext === 'fts' || ext === 'tiff' || ext === 'tif') {
              bpp = 16;
          }
      }
      const maxVal = bpp <= 8 ? 255 : 65535;

      if (cache && cache.ch0) {
          const { ch0, width, height } = cache;
          const len = width * height;
          const sampleStep = len > 500000 ? 10 : 1;
          const samples: number[] = [];
          for (let i = 0; i < len; i += sampleStep) {
              samples.push(ch0[i]);
          }
          samples.sort((a, b) => a - b);
          const p01 = samples[Math.floor(samples.length * 0.01)] || 0;
          const p99 = samples[Math.floor(samples.length * 0.99)] || maxVal;
          setBlackPoint(Math.max(0, Math.floor(p01)));
          setWhitePoint(Math.min(maxVal, Math.ceil(p99)));
          setMidPoint(1.0);
          return;
      }

      if (rawFitsData && rawFitsData.ch0) {
          const { ch0, width, height } = rawFitsData;
          const len = width * height;
          const sampleStep = len > 500000 ? 10 : 1;
          const samples: number[] = [];
          for (let i = 0; i < len; i += sampleStep) {
              samples.push(ch0[i]);
          }
          samples.sort((a, b) => a - b);
          const p01 = samples[Math.floor(samples.length * 0.01)] || 0;
          const p99 = samples[Math.floor(samples.length * 0.99)] || maxVal;
          setBlackPoint(Math.max(0, Math.floor(p01)));
          setWhitePoint(Math.min(maxVal, Math.ceil(p99)));
          setMidPoint(1.0);
          return;
      }
      
      if (!canvasRef.current) return;
      const ctx = canvasRef.current.getContext('2d');
      if (!ctx) return;
      const w = canvasRef.current.width;
      const h = canvasRef.current.height;
      if (w <= 0 || h <= 0) return;

      if (lastDrawableRef.current) {
          ctx.drawImage(lastDrawableRef.current, 0, 0, w, h);
      } else if (lastRawFrameRef.current) {
          const rawImgData = new ImageData(lastRawFrameRef.current.sourceBuffer, w, h);
          ctx.putImageData(rawImgData, 0, 0);
      }

      const imgData = ctx.getImageData(0, 0, w, h);
      const data = imgData.data;
      const len = w * h;
      const sampleStep = len > 500000 ? 10 : 1;
      const samples: number[] = [];
      for (let i = 0; i < len; i += sampleStep) {
          samples.push(data[i * 4]);
      }
      samples.sort((a, b) => a - b);
      const p01 = (samples[Math.floor(samples.length * 0.01)] || 0) * (maxVal / 255);
      const p99 = (samples[Math.floor(samples.length * 0.99)] || 255) * (maxVal / 255);
      setBlackPoint(Math.max(0, Math.floor(p01)));
      setWhitePoint(Math.min(maxVal, Math.ceil(p99)));
      setMidPoint(1.0);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0]; if (!file) return;
      onStopStream?.();
      resetImagingData();
      const reader = new FileReader();
      if (/\.fits?$/i.test(file.name)) {
          reader.onload = async (ev) => { if (ev.target?.result instanceof ArrayBuffer) { const res = await AstroService.rawFitsToDisplay(ev.target.result, 'fits', debayerPattern); if (res.url) { setLoadedImage(res.url); setLoadedImageName(file.name); setLocalFitsHeaders(res.headers); } } };
          reader.readAsArrayBuffer(file);
      } else {
          reader.onload = (ev) => { if (typeof ev.target?.result === 'string') { setLoadedImage(ev.target.result); setLoadedImageName(file.name); setLocalFitsHeaders(null); } };
          reader.readAsDataURL(file);
      }
  };

  const handleAbortSolve = useCallback(() => {
      if (solveAbortControllerRef.current) {
          solveAbortControllerRef.current.abort();
          solveAbortControllerRef.current = null;
      }
      setWcsStatus('Failed');
      setSolvingProgress(t('imagingView.solveAborted', '解析を中止しました'));
  }, [t]);

  const handleSolveWCS = async () => {
      if (plateSolverType === 'Remote' && !apiKey) { alert(t('autoCenter.error.apiKey')); return; }
      const cleanCanvas = buildCleanCanvas();
      let imageUrl: string | null | undefined = cleanCanvas?.toDataURL('image/jpeg', 0.85);
      if (!imageUrl && loadedImage && loadedImage !== 'raw-data-available') imageUrl = loadedImage;
      if (!imageUrl) return;

      if (solveAbortControllerRef.current) {
          solveAbortControllerRef.current.abort();
      }

      const controller = new AbortController();
      solveAbortControllerRef.current = controller;

      setWcsStatus('Solving'); setSolvingProgress(t('imagingView.captureInfo.solving'));
      try {
          let optRa: number | undefined;
          let optDec: number | undefined;
          let optRadius: number | undefined;

          if (selectedObject) {
              try {
                  optRa = hmsToDegrees(selectedObject.ra);
                  optDec = dmsToDegrees(selectedObject.dec);
                  if (isSolveSuccessRef.current) {
                      const fov = calculateCameraFov();
                      optRadius = fov * 3;
                      console.log(`[Solver] Narrow search range applied: fov=${fov.toFixed(3)}, radius=${optRadius.toFixed(3)}`);
                  }
              } catch (err) {
                  console.warn("Failed to parse selected object coordinates:", err);
              }
          }

          const result = (plateSolverType === 'Local') 
              ? await solveImageLocal(imageUrl, localSolverSettings.host, localSolverSettings.port, setSolvingProgress, optRa, optDec, optRadius, controller.signal)
              : await solveImageAstrometryNet(imageUrl, apiKey, setSolvingProgress, controller.signal);
          
          if (controller.signal.aborted) {
              return;
          }

          if (result.success && result.calibration) {
              setWcsStatus('Success'); setSolvedCalibration(result.calibration); setNativeAnnotations(result.annotations);
              if (result.imageWidth) setSolverImageDimensions({ width: result.imageWidth, height: result.imageHeight! });
              setShowAnnotations(true); AstroService.syncToCoordinates(result.calibration.ra, result.calibration.dec);
              isSolveSuccessRef.current = true;
          } else { 
              setWcsStatus('Failed'); 
              setSolvingProgress(result.error === "Aborted" || result.error === "DOMException: The user aborted a request." ? t('imagingView.solveAborted', '解析を中止しました') : (result.error || 'Unknown error')); 
          }
      } catch (e: any) { 
          if (controller.signal.aborted) return;
          setWcsStatus('Failed'); 
          setSolvingProgress(e.message); 
      } finally {
          if (solveAbortControllerRef.current === controller) {
              solveAbortControllerRef.current = null;
          }
      }
  };

  const handleMouseDown = (e: React.MouseEvent | React.TouchEvent) => {
      if ('touches' in e && e.touches.length === 2) { 
          e.preventDefault();
          lastPinchDist.current = getDistance(e.touches[0], e.touches[1]); 
          return; 
      }
      setIsDragging(true); 
      const cX = 'touches' in e ? e.touches[0].clientX : (e as React.MouseEvent).clientX;
      const cY = 'touches' in e ? e.touches[0].clientY : (e as React.MouseEvent).clientY;
      setDragStart({ x: cX - pan.x, y: cY - pan.y }); 
      setStartClickTime(Date.now()); 
      if (cursor !== 'pointer') setCursor('grabbing');
  };

  const handleMouseMove = (e: React.MouseEvent | React.TouchEvent) => {
      if ('touches' in e && e.touches.length === 2) {
          e.preventDefault();
          const dist = getDistance(e.touches[0], e.touches[1]);
          if (lastPinchDist.current !== null) {
              const delta = (dist - lastPinchDist.current!) * 0.005;
              setZoom(prev => Math.max(0.01, Math.min(20, prev * (1 + delta))));
          }
          lastPinchDist.current = dist; 
          return;
      }
      const cX = 'touches' in e ? e.touches[0].clientX : (e as React.MouseEvent).clientX;
      const cY = 'touches' in e ? e.touches[0].clientY : (e as React.MouseEvent).clientY;
      if (isDragging) {
          e.preventDefault();
          setPan({ x: cX - dragStart.x, y: cY - dragStart.y }); 
          return; 
      }
      if (containerRef.current && showAnnotations && hitRegions.current.length > 0) {
          const rect = containerRef.current.getBoundingClientRect(); 
          const mX = cX - rect.left; 
          const mY = cY - rect.top;
          let isHover = false; 
          const w = imageDimensions?.width || 0;
          const h = imageDimensions?.height || 0;
          for (const hit of hitRegions.current) {
              let sX = flipH ? pan.x + (w * zoom) - (hit.x * zoom) : pan.x + (hit.x * zoom);
              let sY = flipV ? pan.y + (h * zoom) - (hit.y * zoom) : pan.y + (hit.y * zoom);
              if (Math.hypot(mX - sX, mY - sY) < Math.max(hit.r * zoom, 20)) { isHover = true; break; }
          }
          setCursor(isHover ? 'pointer' : 'grab');
      } else setCursor(isDragging ? 'grabbing' : 'grab');
  };

  const handleMouseUp = (e: React.MouseEvent | React.TouchEvent) => {
      if (lastPinchDist.current !== null) { lastPinchDist.current = null; return; }
      setIsDragging(false); if (cursor !== 'pointer') setCursor('grab');
      if (Date.now() - startClickTime < 200) {
          if (containerRef.current && showAnnotations && hitRegions.current.length > 0) {
              const cX = 'changedTouches' in e ? e.changedTouches[0].clientX : (e as React.MouseEvent).clientX;
              const cY = 'changedTouches' in e ? e.changedTouches[0].clientY : (e as React.MouseEvent).clientY;
              const rect = containerRef.current.getBoundingClientRect(); const mX = cX - rect.left; const mY = cY - rect.top;
              let bestHit = null; let minD = Infinity; 
              const w = imageDimensions?.width || 0;
              const h = imageDimensions?.height || 0;
              for (const hit of hitRegions.current) {
                  let sX = flipH ? pan.x + (w * zoom) - (hit.x * zoom) : pan.x + (hit.x * zoom);
                  let sY = flipV ? pan.y + (h * zoom) - (hit.y * zoom) : pan.y + (hit.y * zoom);
                  const dist = Math.hypot(mX - sX, mY - sY);
                  if (dist < Math.max(hit.r * zoom, 20) && dist < minD) { minD = dist; bestHit = hit; }
              }
              if (bestHit) {
                  const obj = { ...bestHit.obj };
                  if (solvedCalibration && solverImageDimensions && imageDimensions) {
                      const wcs = pixelToWcs(bestHit.x / (imageDimensions.width/solverImageDimensions.width), bestHit.y / (imageDimensions.height/solverImageDimensions.height), solvedCalibration, solverImageDimensions.width, solverImageDimensions.height);
                      if (wcs) { obj.ra = decimalToSexagesimal(wcs.ra / 15); obj.dec = decimalToSexagesimal(wcs.dec); }
                  }
                  const normalizeName = (s: string) => s.toUpperCase().replace(/\s+/g, '');
                  const rawName = obj.name || '';
                  const candidates = [normalizeName(rawName)];
                  const ngcMatch = rawName.match(/NGC\s*(\d+)/i);
                  if (ngcMatch && NGC_TO_MESSIER[parseInt(ngcMatch[1], 10)]) {
                      candidates.push(normalizeName(NGC_TO_MESSIER[parseInt(ngcMatch[1], 10)]));
                  }
                  const matched = CELESTIAL_OBJECTS.find(o => candidates.includes(normalizeName(o.name)) || candidates.includes(normalizeName(o.id)))
                      || EXTENDED_DSO_CATALOG.find(o => candidates.includes(normalizeName(o.name)) || candidates.includes(normalizeName(o.id)));
                  const targetObj = matched ? { ...matched } : obj;
                  if (onCenter) onCenter(targetObj);
                  else onSelectObject(targetObj);
                  setIsHudOpen(true); return;
              }
          }
          if (selectedObject) setIsHudOpen(!isHudOpen);
      }
  };

  const handleZoomStep = useCallback((factor: number) => {
      if (!containerRef.current) return;
      const { clientWidth: cw, clientHeight: ch } = containerRef.current;
      const sx = cw / 2;
      const sy = ch / 2;

      setZoom(prevZoom => {
          const nextZoom = Math.max(0.01, Math.min(20, prevZoom * factor));
          const ratio = nextZoom / prevZoom;
          setPan(prevPan => ({
              x: sx - (sx - prevPan.x) * ratio,
              y: sy - (sy - prevPan.y) * ratio
          }));
          return nextZoom;
      });
  }, []);

  useEffect(() => {
      if (!containerRef.current) return;
      const observer = new ResizeObserver(() => {
          if (imageDimensions) {
              fitImageToScreen(imageDimensions.width, imageDimensions.height);
          }
      });
      observer.observe(containerRef.current);
      return () => observer.disconnect();
  }, [imageDimensions, fitImageToScreen]);

  const tX = pan.x + (flipH && imageDimensions ? imageDimensions.width * zoom : 0);
  const tY = pan.y + (flipV && imageDimensions ? imageDimensions.height * zoom : 0);
  const hasContent = loadedImage || lastSafeImage || (canvasRef.current && canvasRef.current.width > 0);

  const stopProp = {
      onMouseDown: (e: React.MouseEvent) => e.stopPropagation(),
      onMouseMove: (e: React.MouseEvent) => e.stopPropagation(),
      onTouchStart: (e: React.TouchEvent) => e.stopPropagation(),
      onTouchMove: (e: React.TouchEvent) => e.stopPropagation(),
  };

  const devices = AstroService.getDevices() || [];
  const cameras = devices.filter((d: any) => d.type === 'Camera' || (d.name && (d.name.toLowerCase().includes('camera') || d.name.toLowerCase().includes('ccd') || d.name.toLowerCase().includes('cam') || d.name.toLowerCase().includes('webcam'))));

  const handleCameraSwitch = useCallback(() => {
      const activeCam = AstroService.getActiveCamera();
      if (cameras.length > 1) {
          const nextCam = cameras.find((c: any) => c.name !== activeCam) || cameras[0];
          AstroService.setActiveCamera(nextCam.name);
      } else if (cameras.length === 1) {
          AstroService.setActiveCamera(cameras[0].name);
      }
  }, [cameras]);

  return (
    <div className="relative w-full h-full bg-black overflow-hidden flex flex-col select-none">
       {!isMini && selectedObject && isHudOpen && (
           <CelestialObjectHUD object={selectedObject} data={selectedObjectData} isConnected={!!isLiveViewActive || isCapturing} onClose={() => setIsHudOpen(false)} localSolverSettings={localSolverSettings} />
       )}
       <div className="relative w-full h-full bg-[#020617] active:cursor-grabbing overflow-hidden touch-none" style={{ cursor, touchAction: 'none' }} ref={containerRef} onWheel={(e) => setZoom(prev => Math.max(0.01, Math.min(20, prev * (1 - e.deltaY * 0.001))))} onMouseDown={handleMouseDown} onMouseMove={handleMouseMove} onMouseUp={handleMouseUp} onMouseLeave={handleMouseUp} onTouchStart={handleMouseDown} onTouchMove={handleMouseMove} onTouchEnd={handleMouseUp}>
        {!isMini && cameras.length > 1 && (
            <div className="absolute top-3 left-3 z-40 pointer-events-auto" {...stopProp}>
                <button
                    onClick={handleCameraSwitch}
                    className="px-2.5 py-1.5 bg-slate-900/90 hover:bg-slate-800 text-slate-200 border border-slate-700 hover:border-red-500 rounded-md shadow-lg text-xs font-bold flex items-center gap-1.5 backdrop-blur-md transition-all active:scale-95"
                    title={t('common.switchCamera') || 'カメラ切替'}
                >
                    <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="text-red-400"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/><path d="m18 22-3-3 3-3"/><path d="m6 2 3 3-3 3"/></svg>
                    <span>{t('common.switchCamera') || 'カメラ切替'}</span>
                </button>
            </div>
        )}
        <input type="file" accept="image/*,.fits,.fit,.fts" className="hidden" ref={fileInputRef} onChange={handleFileChange} />
        <canvas ref={canvasRef} className="absolute top-0 left-0 origin-top-left rendering-pixelated" style={{ transform: `translate(${tX}px, ${tY}px) scale(${zoom}) scaleX(${flipH ? -1 : 1}) scaleY(${flipV ? -1 : 1})` }} />
        {showHistogram && displayHistogram && !isMini && (
            <div 
                className="absolute top-16 right-2 md:right-4 bg-slate-900/95 p-2 rounded-lg border border-slate-700 shadow-xl w-60 md:w-64 z-40 pointer-events-auto backdrop-blur-md animate-fadeIn flex flex-col gap-1 max-h-[80vh] overflow-y-auto scrollbar-hide"
                {...stopProp}
            >
                <div className="flex justify-between items-center border-b border-slate-700 pb-1 mb-1"><span className="text-[10px] font-bold text-slate-300 flex items-center gap-1"><HistogramIcon className="w-3 h-3" />{t('imagingView.histogram')}</span><button onClick={() => setShowHistogram(false)} className="text-slate-400 hover:text-white p-1 rounded hover:bg-slate-700"><CloseIcon className="w-4 h-4" /></button></div>
                <div className="flex items-end w-full h-20 md:h-24 gap-px opacity-90 border-b border-slate-700 pb-1 mb-1 relative overflow-hidden">
                    <svg width="100%" height="100%" viewBox="0 0 256 100" preserveAspectRatio="none">
                        <path d={`M0,100 ${displayHistogram.r.map((v, i) => `L${i},${100 - (v / displayHistogram.max) * 100}`).join(' ')} L255,100`} fill="rgba(239, 68, 68, 0.5)" />
                        <path d={`M0,100 ${displayHistogram.g.map((v, i) => `L${i},${100 - (v / displayHistogram.max) * 100}`).join(' ')} L255,100`} fill="rgba(34, 197, 94, 0.5)" style={{mixBlendMode: 'screen'}} />
                        <path d={`M0,100 ${displayHistogram.b.map((v, i) => `L${i},${100 - (v / displayHistogram.max) * 100}`).join(' ')} L255,100`} fill="rgba(59, 130, 246, 0.5)" style={{mixBlendMode: 'screen'}} />
                    </svg>
                </div>
                <div className="space-y-1">
                    <div className="flex justify-between text-[10px] text-slate-400"><span>{t('imagingView.blackPoint')}</span><span>{blackPoint}</span></div>
                    <input type="range" min="0" max={bitDepth <= 8 ? 255 : 65535} value={blackPoint} onChange={(e) => setBlackPoint(Number(e.target.value))} className="w-full h-1 bg-slate-700 rounded-lg appearance-none cursor-pointer" />
                    <div className="flex justify-between text-[10px] text-slate-400"><span>{t('imagingView.midTones')} (γ)</span><span>{midPoint.toFixed(2)}</span></div>
                    <input type="range" min="0.1" max="3.0" step="0.05" value={midPoint} onChange={(e) => setMidPoint(Number(e.target.value))} className="w-full h-1 bg-slate-700 rounded-lg appearance-none cursor-pointer" />
                    <div className="flex justify-between text-[10px] text-slate-400"><span>{t('imagingView.whitePoint')}</span><span>{whitePoint}</span></div>
                    <input type="range" min="0" max={bitDepth <= 8 ? 255 : 65535} value={whitePoint} onChange={(e) => setWhitePoint(Number(e.target.value))} className="w-full h-1 bg-slate-700 rounded-lg appearance-none cursor-pointer" />
                </div>
                <div className="flex gap-2 mt-1"><button onClick={handleAutoStretch} className="flex-1 bg-blue-700 hover:bg-blue-600 text-white text-[10px] py-1 rounded border border-blue-600 font-bold">{t('imagingView.autoStretch')}</button><button onClick={() => { setBlackPoint(0); setWhitePoint(bitDepth <= 8 ? 255 : 65535); setMidPoint(1.0); }} className="flex-1 bg-slate-700 hover:bg-slate-600 text-white text-[10px] py-1 rounded border border-slate-600">{t('imagingView.reset')}</button></div>
            </div>
        )}
        {((isCapturing || isLiveViewActive || isPreviewLoading) && !externalImage && !loadedImage) && (
            <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none z-20"><div className="flex flex-col items-center gap-3"><div className="w-8 h-8 border-4 border-t-red-500 border-slate-700 rounded-full animate-spin"></div><span className="text-slate-400 animate-pulse text-sm font-mono">{isPreviewLoading ? t('controlPanel.preview') + "..." : t('imagingView.waitingForStream')}</span></div></div>
        )}
        {!loadedImage && !externalImage && !isCapturing && !isLiveViewActive && !isPreviewLoading && (<div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none"><div className="text-slate-500 mb-4">{t('imagingView.noTarget')}</div></div>)}
        {decodeError && (<div className="absolute top-4 left-4 bg-red-900/80 px-3 py-1 rounded border border-red-500 flex items-center gap-2 pointer-events-none z-40"><span className="w-2 h-2 rounded-full bg-red-500 animate-pulse"></span><span className="text-xs text-red-200 font-mono font-bold">{t('imagingView.decodingError')}</span></div>)}
        
        {isCapturing && captureProgress && (
            <div className="absolute top-4 left-4 z-40 pointer-events-none flex flex-col gap-1">
                <div className="bg-black/60 backdrop-blur-md border border-red-500/50 px-3 py-2 rounded-lg shadow-2xl flex flex-col gap-1 min-w-[120px]">
                    <div className="flex justify-between items-center gap-4">
                        <span className="text-[10px] font-black text-red-500 tracking-widest uppercase italic">Stacking</span>
                        <span className="text-xs font-mono text-white font-bold">
                            {captureProgress.count} / {captureProgress.total === 0 ? '∞' : captureProgress.total}
                        </span>
                    </div>
                    <div className="w-full bg-slate-800/50 h-1 rounded-full overflow-hidden border border-white/5">
                        <div 
                            className="bg-red-600 h-full transition-all duration-500 shadow-[0_0_8px_rgba(220,38,38,0.5)]" 
                            style={{ width: captureProgress.total === 0 ? '100%' : `${Math.min(100, (captureProgress.count / captureProgress.total) * 100)}%` }}
                        />
                    </div>
                </div>
            </div>
        )}
      </div>

       {!isMini && (
           <div className="absolute bottom-4 md:bottom-4 left-1/2 -translate-x-1/2 z-30 pointer-events-auto flex gap-2 items-end">
               {!(isCapturing || isLiveViewActive || isPreviewLoading) && (
                   <Button onClick={() => fileInputRef.current?.click()} className="shadow-lg bg-slate-800/80 hover:bg-red-700 backdrop-blur-sm border border-slate-600 text-xs sm:text-sm">
                       <ListIcon className="w-4 h-4 sm:w-5 sm:h-5"/> {t('imagingView.loadImage')}
                   </Button>
               )}
               {(hasContent) && wcsStatus === 'Success' && selectedObject && (
                   <Button onClick={() => onShowInfo(selectedObject.name)} className="shadow-lg bg-red-800/80 hover:bg-red-700 backdrop-blur-sm border border-red-600 text-xs sm:text-sm">
                       {t('controlPanel.showObjectInfo')}
                   </Button>
               )}
           </div>
       )}

       {/* 修正：右側のボタン群。モバイルでは位置を下げ(bottom-20)、サイズを小型化(w-9 h-9) */}
       {!isMini && (
           <div 
               className="absolute bottom-20 md:bottom-4 right-2 md:right-4 flex flex-col gap-1 md:gap-2 z-30 pointer-events-auto items-end"
               onMouseDown={stopProp.onMouseDown} onTouchStart={stopProp.onTouchStart}
           >
                <button onClick={() => setShowMetadataModal(true)} className="w-9 h-9 md:w-12 md:h-12 flex items-center justify-center bg-slate-800 rounded-full text-white border border-slate-600 hover:bg-slate-700 shadow-lg" title={t('imagingView.metaBtn')}>
                    <span className="text-[10px] md:text-xs font-black uppercase">Meta</span>
                </button>
                <button onClick={() => setShowHistogram(!showHistogram)} className={`w-9 h-9 md:w-12 md:h-12 rounded-full border shadow-lg flex items-center justify-center transition-colors ${showHistogram ? 'bg-red-700 text-white border-red-500' : 'bg-slate-800 text-slate-400 border-slate-600'}`} title={t('tooltips.histogram')}>
                    <HistogramIcon className="w-5 h-5 md:w-6 md:h-6" />
                </button>
                {(hasContent) && (
                    <div className="relative">
                        <button onClick={() => setShowSaveMenu(!showSaveMenu)} className="w-9 h-9 md:w-12 md:h-12 flex items-center justify-center bg-slate-800 rounded-full text-white border border-slate-600 hover:bg-slate-700 shadow-lg" title={t('tooltips.saveImage')}>
                            <SaveIcon className="w-5 h-5 md:w-6 md:h-6"/>
                        </button>
                        {showSaveMenu && (
                            <div className="absolute bottom-full right-0 mb-2 bg-slate-800 rounded-lg border border-slate-600 shadow-xl overflow-hidden flex flex-col w-28 md:w-32">
                                <button className="px-3 py-2 text-xs text-left hover:bg-slate-700 text-slate-200" onClick={async () => { const cleanCanvas = buildCleanCanvas(); if (cleanCanvas) { const mountPos = AstroService.getTelescopePosition(); const blob = exportJPEG(cleanCanvas, exifBinary, solvedCalibration, location, mountPos); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = 'capture.jpg'; a.click(); } setShowSaveMenu(false); }}>JPEG</button>
                                <button className="px-3 py-2 text-xs text-left hover:bg-slate-700 text-slate-200" onClick={async () => { const cleanCanvas = buildCleanCanvas(); if (cleanCanvas) { const mountPos = AstroService.getTelescopePosition(); const blob = await exportFITS(cleanCanvas, solvedCalibration, location, mountPos, buildRawExportData(), getHistogramExportParams()); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = 'capture.fits'; a.click(); } setShowSaveMenu(false); }}>FITS</button>
                                <button className="px-3 py-2 text-xs text-left hover:bg-slate-700 text-slate-200" onClick={async () => { const cleanCanvas = buildCleanCanvas(); if (cleanCanvas) { const mountPos = AstroService.getTelescopePosition(); const blob = await exportTIFF(cleanCanvas, solvedCalibration, location, mountPos, buildRawExportData(), getHistogramExportParams()); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = 'capture.tif'; a.click(); } setShowSaveMenu(false); }}>TIFF</button>
                                <button className="px-3 py-2 text-xs text-left hover:bg-slate-700 text-slate-200" onClick={async () => { const cleanCanvas = buildCleanCanvas(); if (cleanCanvas) { const mountPos = AstroService.getTelescopePosition(); const blob = await exportPNG(cleanCanvas, solvedCalibration, location, mountPos); const url = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = url; a.download = 'capture.png'; a.click(); } setShowSaveMenu(false); }}>PNG</button>
                            </div>
                        )}
                    </div>
                )}
                <button onClick={() => handleZoomStep(1.5)} className="w-9 h-9 md:w-12 md:h-12 flex items-center justify-center bg-slate-800 rounded-full text-white border border-slate-600 hover:bg-slate-700 shadow-lg" title={t('tooltips.zoomIn')}>
                    <ZoomInIcon className="w-5 h-5 md:w-6 md:h-6"/>
                </button>
                <button onClick={() => fitImageToScreen(imageDimensions?.width || 100, imageDimensions?.height || 100)} className="w-9 h-9 md:w-12 md:h-12 flex items-center justify-center bg-slate-800 rounded-full text-white border border-slate-600 hover:bg-slate-700 shadow-lg" title={t('tooltips.resetView')}>
                    <ResetIcon className="w-5 h-5 md:w-6 md:h-6"/>
                </button>
                <button onClick={() => handleZoomStep(0.7)} className="w-9 h-9 md:w-12 md:h-12 flex items-center justify-center bg-slate-800 rounded-full text-white border border-slate-600 hover:bg-slate-700 shadow-lg" title={t('tooltips.zoomOut')}>
                    <ZoomOutIcon className="w-5 h-5 md:w-6 md:h-6"/>
                </button>
           </div>
       )}

       {!isMini && (
           <div className={`absolute top-12 left-2 md:top-auto md:bottom-4 z-30 flex flex-col items-start gap-2 transition-all duration-300`}>
               <div className="bg-slate-900/80 p-3 rounded-lg border border-red-900/30 backdrop-blur-sm shadow-lg w-44 pointer-events-auto box-border">
                   <div className="flex justify-between items-center border-b border-red-900/30 pb-2 mb-2 cursor-pointer" onClick={() => setIsPanelCollapsed(!isPanelCollapsed)}>
                       <h3 className="text-red-400 font-bold text-xs">{t('imagingView.plateSolvingTitle', { type: plateSolverType })}</h3>
                       {isPanelCollapsed ? <ChevronUpIcon className="w-3 h-3 text-slate-400"/> : <ChevronDownIcon className="w-3 h-3 text-slate-400"/>}
                   </div>
                   {!isPanelCollapsed && (
                       <div className="space-y-3">
                           <div className="flex gap-2 justify-between">
                               <button onClick={() => setFlipH(!flipH)} title={t('tooltips.flip')} className={`flex-1 text-[10px] py-1 rounded border transition-colors ${flipH ? 'bg-red-700 border-red-500 text-white' : 'bg-slate-800 border-slate-600 text-slate-300'}`}>{t('imagingView.flipH')}</button>
                               <button onClick={() => setFlipV(!flipV)} title={t('tooltips.flip')} className={`flex-1 text-[10px] py-1 rounded border transition-colors ${flipV ? 'bg-red-700 border-red-500 text-white' : 'bg-slate-800 border-slate-600 text-slate-300'}`}>{t('imagingView.flipV')}</button>
                           </div>
                           <div className="flex gap-2">
                               <button onClick={() => setSwapRB(!swapRB)} title={t('tooltips.swapRB')} className={`flex-1 text-[10px] py-1 rounded border transition-colors ${swapRB ? 'bg-blue-700 border-blue-500 text-white' : 'bg-slate-800 border-slate-600 text-slate-300'}`}>{t('imagingView.swapRB')}</button>
                           </div>
                           <div className="flex flex-col gap-1">
                               <label className="text-[10px] text-slate-400">{t('imagingView.debayerPattern')}</label>
                               <select 
                                   value={debayerPattern} title={t('tooltips.debayer')} 
                                   onChange={(e) => {
                                       setDebayerPattern(e.target.value);
                                       if (loadedImageName?.toLowerCase().endsWith('.fits') || loadedImageName?.toLowerCase().endsWith('.fit')) {
                                           AstroService.reprocessRawFITS(e.target.value);
                                       }
                                   }}
                                   className="bg-slate-800 border border-slate-600 rounded px-1 py-0.5 text-[10px] text-slate-200 outline-none focus:border-red-500"
                               >
                                   <option value="Auto">Auto</option>
                                   <option value="RGGB">RGGB</option>
                                   <option value="BGGR">BGGR</option>
                                   <option value="GRBG">GRBG</option>
                                   <option value="GBRG">GBRG</option>
                               </select>
                           </div>
                           <div className="flex justify-between items-center text-xs">
                               <span className="text-slate-400">WCS:</span>
                               <span className={wcsStatus === 'Success' ? 'text-green-400' : (wcsStatus === 'Failed' ? 'text-red-400' : 'text-slate-200')}>{wcsStatus === 'Solving' ? (solvingProgress || t('imagingView.captureInfo.solving')) : wcsStatus}</span>
                           </div>
                           {wcsStatus === 'Solving' && (<div className="w-full bg-slate-700 h-1 rounded-full overflow-hidden mt-1"><div className="h-full bg-red-500 animate-pulse w-2/3"></div></div>)}
                           {wcsStatus === 'Success' && (<div className="flex items-center gap-2"><span className="text-xs text-slate-400">Annotations</span><input type="checkbox" checked={showAnnotations} onChange={(e) => setShowAnnotations(e.target.checked)} className="rounded bg-slate-700 border-slate-600" /></div>)}
                           <div className="pt-2 border-t border-slate-700">
                               {plateSolverType === 'Remote' && (<input type="password" value={apiKey} onChange={(e) => onApiKeyChange?.(e.target.value)} className="w-full bg-slate-800 border border-slate-600 rounded px-2 py-1 text-xs text-slate-200 mb-2 select-text" placeholder={t('imagingView.apiKey')} />)}
                               {plateSolverType === 'Local' && (<div className="text-[10px] text-slate-500 mb-2 truncate">Using: {localSolverSettings.host}:{localSolverSettings.port}</div>)}
                               {wcsStatus === 'Solving' ? (
                                   <Button onClick={handleAbortSolve} title={language === 'ja' ? '解析を中止します' : 'Abort Solve'} className="w-full text-xs py-1 h-8 bg-red-600 hover:bg-red-500 border border-red-500 text-white font-bold">{language === 'ja' ? '停止' : 'Stop'}</Button>
                               ) : (
                                   <Button onClick={handleSolveWCS} title={language === 'ja' ? 'プレートソルブを実行' : 'Solve Field'} className="w-full text-xs py-1 h-8">{language === 'ja' ? '解析開始' : 'Start Solving'}</Button>
                               )}
                           </div>
                       </div>
                   )}
               </div>
           </div>
       )}
        <MetadataViewer isOpen={showMetadataModal} onClose={() => setShowMetadataModal(false)} exifData={parsedExif} wcsData={solvedCalibration} fitsHeaders={localFitsHeaders || externalMetadata}/>
    </div>
  );
};
