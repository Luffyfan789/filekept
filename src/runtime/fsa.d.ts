// Parts of the File System Access API that TypeScript's DOM library does not
// declare (they ship in Chromium browsers only).

interface FilekeptPermissionDescriptor {
  mode?: 'read' | 'readwrite';
}

interface FileSystemHandle {
  queryPermission?(descriptor?: FilekeptPermissionDescriptor): Promise<PermissionState>;
  requestPermission?(descriptor?: FilekeptPermissionDescriptor): Promise<PermissionState>;
}

interface FilekeptOpenPickerOptions {
  id?: string;
  multiple?: boolean;
  types?: { description?: string; accept: Record<string, string[]> }[];
}

interface Window {
  showOpenFilePicker?(options?: FilekeptOpenPickerOptions): Promise<FileSystemFileHandle[]>;
}

interface DataTransferItem {
  getAsFileSystemHandle?(): Promise<FileSystemHandle | null>;
}
