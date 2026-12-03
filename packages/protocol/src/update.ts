/**
 * 鑷姩鏇存柊锛圡3 鏀跺熬锛夛細鏈疆鍙仛"妫€鏌?杩欎竴娈点€? *
 * 涓轰粈涔堜笉涓€璧峰仛涓嬭浇涓庡畨瑁咃細鏈鍚嶇殑浜х墿瑁呬笂涔熶細琚?SmartScreen 鎷︺€丯SIS 瑕佽仈缃戝伐鍏烽摼锛? * 杩欏彴鏈哄櫒涓婇獙涓嶄簡鐨勪簨涓嶅啓杩涙枃妗ｏ紙瑙併€?0-宸ョ▼/04銆嬄? 涓庝氦鎺ユ枃妗?搂3.1 鐨勮瘹瀹炶竟鐣岋級銆? * 鎵€浠ヨ繖閲屽彧鍥炵瓟涓€涓棶棰橈細"鏈夋病鏈夋瘮鎴戠幇鍦ㄦ洿鏂扮殑鐗堟湰锛屽畠鍦ㄥ摢銆佽鏄庢槸浠€涔堛€佹憳瑕佹槸浠€涔?銆? *
 * 杩欓噷鍙斁璺ㄨ繘绋嬪叡浜殑褰㈢姸涓庨粯璁ゅ€硷紝涓嶆斁浠讳綍杩愯鏃朵緷璧栥€? */

/** 鍙戝竷閫氶亾銆俠eta 鍙彂鍐呯綉锛屽叕缃戦€氶亾姘歌繙鍙彂 stable锛堛€?0-宸ョ▼/04銆嬄?.1锛?*/
export type UpdateChannel = "stable" | "beta";

export interface UpdateSettings {
  /** 鏇存柊婧愭牴鍦板潃锛堟湯灏炬枩鏉犲彲鏈夊彲鏃狅級銆傜┖涓?= 娌￠厤锛屾鏌ヤ細鐩存帴璇?杩樻病濉洿鏂版簮" */
  feedUrl: string;
  channel: UpdateChannel;
  /** 清单文件名，stable/beta 分别使用各自的便携更新清单。 */
  manifestFile?: string;
}

export const DEFAULT_UPDATE_SETTINGS: UpdateSettings = {
  feedUrl: "https://github.com/tinglan-ai/HiBot/releases/latest/download",
  channel: "stable",
  manifestFile: "latest-portable.yml",
};

/** 便携更新清单中的版本、文件名、摘要和精确 ZIP 大小。 */
export interface UpdateManifest {
  version: string;
  /** 便携 ZIP 相对更新源的文件名。 */
  file: string;
  /** base64 鐨?sha512銆傝繖閲屽彧閫忎紶锛氫笅杞借惤鐩樻椂鎷垮畠姣斿锛屼笉鍖归厤灏辨嫆缁?*/
  sha512: string;
  /** ZIP 鐨勭簿纭瓧鑺傛暟銆?*/
  size?: number;
  /** 鏇存柊璇存槑锛屾竻鍗曟病鍐欏氨鏄┖涓?*/
  notes: string;
  releasedAt: string | null;
}

/**
 * 妫€鏌ョ粨鏋滀笁鎬併€? *
 * 鍋氭垚鍙鲸璇嗚仈鍚堣€屼笉鏄?涓€涓璞?+ 鑻ュ共鍙€夊瓧娈?锛氱晫闈㈡寜 state 鍒嗘敮灏变笉浼氭紡鎺? * "涓嶅彲鐢?杩欎竴鎬佲€斺€旀妸缃戠粶澶辫触鐢绘垚"宸叉槸鏈€鏂?鏄繖绫诲姛鑳芥渶鍧忕殑涓€绉嶈皫銆? */
export type UpdateCheckResult =
  | { state: "up-to-date"; current: string; channel: UpdateChannel }
  | {
      state: "available";
      current: string;
      channel: UpdateChannel;
      /** 婧愪笂鐨勬渶鏂扮増鏈?*/
      version: string;
      /** 瀹屾暣涓嬭浇鍦板潃锛岀敱瀹夸富鎸?婧?+ 閫氶亾鐩綍 + 鏂囦欢鍚?鎷煎ソ锛岀晫闈笉鐢ㄧ煡閬撶洰褰曡鍒?*/
      downloadUrl: string;
      sha512: string;
      size?: number;
      notes: string;
      releasedAt: string | null;
    }
  | { state: "unavailable"; current: string; reason: string };

/**
 * 涓嬭浇骞舵牎楠岀殑缁撴灉銆備笌妫€鏌ュ悓鏋勭殑涓夋€侊紝浣嗚涔変笉鍚岋細
 * - downloaded锛氭枃浠跺凡缁忚惤鍦ㄧ鐩樹笂锛屼笖鎽樿涓庢竻鍗曚竴鑷达紱
 * - rejected锛氭憳瑕?*涓嶄竴鑷?*鈥斺€旀枃浠跺凡鍒犳帀锛岀粷涓嶇暀鍦ㄧ洏涓婅浜鸿瑁咃紱
 * - unavailable锛氭病鍦板潃銆佺綉缁溿€佺鐩樼瓑锛屾枃浠舵病钀界洏鎴栨病鍐欏畬銆? *
 * 杩欓噷鍒绘剰娌℃湁 "installing" / "installed"锛氭湰鐗堜笉瀹夎锛堟湭绛惧悕浜х墿浼氳 SmartScreen 鎷︼級锛? * 瑁呬綔浼氬畨瑁呮瘮涓嶅仛鏇寸碂銆? */
export type UpdateDownloadResult =
  | {
      state: "downloaded";
      version: string;
      /** 钀界洏鍚庣殑瀹屾暣璺緞 */
      path: string;
      bytes: number;
    }
  | { state: "rejected"; version: string; reason: string }
  | { state: "unavailable"; reason: string };

/**
 * 涓嬭浇瀹屾垚鍚庤惤涓€鏉?寰呰璁板綍"銆? *
 * 涓轰粈涔堜笉璁╁鎴风鍦ㄥ畨瑁呮椂鎶婅矾寰勪紶涓婃潵锛氶偅绛変簬缁欏涓诲紑浜嗕竴涓?鎵ц浠绘剰绋嬪簭"鐨勫彛瀛愶紝
 * 鑰屾洿鏂版簮鏈潵灏辨槸鑳藉線鏈哄櫒涓婃斁鏂囦欢鐨勫湴鏂广€傝鐨勬椂鍊欏彧璁よ繖鏉¤褰曪紝涓旇姹傜鐩樹笂鐨勬枃浠? * 涓庤褰曢噷鐨?sha512 浠嶇劧涓€鑷达紙闃叉浠庝笅杞藉畬鎴愬埌鐐瑰畨瑁呬箣闂磋鏇挎崲鎺夛級銆? */
export interface UpdateReady {
  version: string;
  path: string;
  /** base64锛屼笌娓呭崟閲岀殑 sha512 鍚屼竴鍙ｅ緞 */
  sha512: string;
  downloadedAt: string;
}

/**
 * 搴旂敤鏇存柊锛氬惎鍔ㄥ畨瑁呭櫒锛岃瀹冪瓑涓荤▼搴忛€€鍑哄悗鍘熷湴瑕嗙洊锛屽啀鎷夎捣鏂扮増鏈€? *
 * 杩欎竴鐗堢湡鐨勪細瑁咃細澶嶇敤浜у搧鑷繁鐨勫畨瑁呭櫒锛堟墦鍖呭悗鐢?Setup.exe 甯?--install-mode 鍚姩鐨勯偅鏉¤矾寰勶級锛? * 鎵€浠ユ洿鏂颁笌棣栨瀹夎璧板悓涓€濂椾唬鐮併€佸悓涓€濂楁敞鍐岃〃涓庡揩鎹锋柟寮忋€傛湭绛惧悕甯︽潵鐨?SmartScreen 鎻愮ず
 * 浠嶇劧鍦紙ADR-0007锛夛紝杩欎竴鐐规敼涓嶄簡銆? */
export type UpdateApplyResult =
  | { state: "applying"; version: string; message: string }
  | { state: "unavailable"; reason: string };
