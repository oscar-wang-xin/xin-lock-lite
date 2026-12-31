/** 旧版 VaultDoc 兼容数据结构：自定义快捷输入功能已移除，仅保留文档字段以无损读写。 */
export interface CustomQuick {
  id?: string;
  name: string;
  insert: string;
}
