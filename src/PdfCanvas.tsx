import { useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';

interface Props {
  pdf: PDFDocumentProxy;
  page: number;
  width: number;
  height: number;
  onError: (message: string) => void;
}

export default function PdfCanvas({ pdf, page, width, height, onError }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setVisible(true);
    });
    if (canvas.current) observer.observe(canvas.current);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let render: RenderTask | undefined;
    void (async () => {
      try {
        const pdfPage = await pdf.getPage(page + 1);
        if (cancelled || !canvas.current) return;
        const initial = pdfPage.getViewport({ scale: 1 });
        const ratio = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = pdfPage.getViewport({ scale: (width / initial.width) * ratio });
        canvas.current.width = Math.ceil(viewport.width);
        canvas.current.height = Math.ceil(viewport.height);
        render = pdfPage.render({ canvas: canvas.current, viewport });
        await render.promise;
      } catch (error) {
        if (!cancelled) {
          console.error('PDF preview failed:', error);
          onError('The PDF preview could not be rendered. Try another document.');
        }
      }
    })();
    return () => {
      cancelled = true;
      render?.cancel();
    };
  }, [pdf, page, width, visible, onError]);

  return (
    <canvas ref={canvas} style={{ width, height }} aria-label={`Preview of page ${page + 1}`} />
  );
}
