export interface AssetRef {
  id: string;
  version: string;
  sha256: string;
}
export interface Assets {
  register(projectId: string, source: string): Promise<AssetRef>;
}
