export type Rect = [number, number, number, number];
export type Point = [number, number];

export interface TextLine {
  id: number;
  text: string;
  rect: Rect;
  fontSize: number;
  font: string;
  color: string;
  editable: boolean;
}

export interface PageInfo {
  width: number;
  height: number;
  lines: TextLine[];
}

export interface DocumentInfo {
  pages: PageInfo[];
}

export type EditAction =
  | { type: 'replaceText'; page: number; lineId: number; text: string }
  | { type: 'addText'; page: number; point: Point; text: string; fontSize: number; color: string }
  | { type: 'highlight'; page: number; rect: Rect }
  | { type: 'ink'; page: number; points: Point[]; color: string }
  | { type: 'rotate'; page: number }
  | { type: 'deletePage'; page: number }
  | { type: 'movePage'; page: number; to: number };

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_PAGES = 250;
