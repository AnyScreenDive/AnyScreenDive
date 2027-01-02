/**
 * AppSim v2.3.1 Android suite presets, locked APK metadata, and audited upstream catalog.
 *
 * All upstream APK downloads are pinned to immutable GitHub Release tags of the public
 * Acrab-Agentic-Labs/AppSim project; OmniLife-AppSim tracks AnyScreenDive/OmniLife-AppSim.
 * Task indexes are 1-based and match `src/appsim/tasks/<app>/eval_<index>.py`.
 */

export const APPSIM_REPO_URL = "https://github.com/Acrab-Agentic-Labs/AppSim";
export const APPSIM_DEFAULT_DIR = "~/.cache/anyscreendive-benchmarks/AppSim";
export const APPSIM_DEFAULT_APK_CACHE = "~/.cache/anyscreendive-benchmarks/appsim-apks";
export const OMNILIFE_APK_VERSION = "2.3.1";

/** Ordered canonical slate of the nine audited domestic AppSim applications. */
export const APPSIM_APP_ORDER = [
  "wechat",
  "ctrip",
  "jd",
  "eleme",
  "rednote",
  "bilibili",
  "gaode",
  "music",
  "tencentmeeting",
];

function defineApp(
  slug,
  displayName,
  chineseName,
  upstreamApp,
  appEnum,
  packageName,
  minSdk,
  repo,
  releaseTag,
  commit,
  apkFileName,
  sizeMb,
  sha256,
  mainActivity = ".MainActivity",
) {
  const fullRepo = repo.includes("/") ? repo : `Acrab-Agentic-Labs/${repo}`;
  return {
    slug,
    displayName,
    chineseName,
    upstreamApp,
    appEnum,
    packageName,
    mainActivity,
    minSdk,
    repo: fullRepo,
    releaseTag,
    commit,
    apkFileName,
    sizeMb,
    sha256,
    downloadUrl: `https://github.com/${fullRepo}/releases/download/${releaseTag}/${apkFileName}`,
  };
}

export const APPSIM_APPS = {
  omnilife: defineApp(
    "omnilife",
    "OmniLife",
    "万象生活",
    "OmniLife",
    "OMNILIFE",
    "dev.omnilife.app",
    26,
    "AnyScreenDive/OmniLife-AppSim",
    `v${OMNILIFE_APK_VERSION}`,
    "4964a1f847f73187a040cc072c486a29bae5c7e1",
    "omnilife-debug.apk",
    19.3,
    "73df1d1682dc59a9742ef6888b8472bad51f741161958864f98b7a8387e5acfa",
    "dev.omnilife.android.MainActivity",
  ),
  authsim: defineApp(
    "authsim",
    "AuthSim",
    "授权中心",
    "AuthSim",
    "AUTHSIM",
    "dev.omnilife.authsim",
    26,
    "AnyScreenDive/OmniLife-AppSim",
    `v${OMNILIFE_APK_VERSION}`,
    "4964a1f847f73187a040cc072c486a29bae5c7e1",
    "authsim-debug.apk",
    2.2,
    "62f8ea6f5c847bf58bc4086d5d71315642c2158eb23e5358a1e78f93c00d7e50",
    "dev.omnilife.authsim.AuthSimActivity",
  ),
  wechat: defineApp("wechat", "WeChat", "微信", "Wechat", "WECHAT", "com.example.fakewechat", 33, "AppSim-Wechat-V2", "v1.0.2", "a5018e355d64843d8ae9fe78b4817091bd5d94bc", "wechat-v1.0.2.apk", 115.8, "0b8dfbc887003da5b9f820ee44c0f4b0364db3002e2f537a8ba32f94e51cc3fe"),
  ctrip: defineApp("ctrip", "Ctrip", "携程", "ctrip_sim", "CTRIP", "com.example.ctrip_sim", 24, "AppSim-Ctrip", "v1.0.1", "a6e50fbd80cedf82a8feb8ff4abeddd9d8157a57", "Ctrip-v1.0.1.apk", 21.8, "27a91b21a1c5f9d06ecf18b3e55c3c50d40f5346433512e272d1140f7bf448f4"),
  jd: defineApp("jd", "JD", "京东", "MyJD", "MYJD", "com.example.jd_sim", 33, "AppSim-JD", "V1.0.0", "23a9606879a8711a560ff8fa9d2282c8d3b3f310", "JD-v1.0.0.apk", 95.7, "51e4d40c7e896112e0bf0cebb45bd2155eb7fc3b12d4b87a7c523ddc106fe39c"),
  eleme: defineApp("eleme", "EleMe", "饿了么", "EleMe", "ELEME", "com.example.eleme_sim", 33, "AppSim-Eleme", "v1.0.1", "383be894dd4358802f6a90ed5cda378604ccd405", "Eleme-v1.0.1.apk", 125.7, "8e3f62aff7f591f442bac4b3e26d7f91971ac29c147832b5fab5f843f7e4702a"),
  rednote: defineApp("rednote", "RedNote", "小红书", "RedNote", "RED_NOTE", "com.example.rednote_sim", 33, "AppSim-RedNote", "v1.0.0", "d5226510f2e8d7fe8d3d85c0263280859509caf5", "RedNote-v1.0.0.apk", 37.9, "186bb06c54a6b7699755596834d4d0412fd631f617e5700048f7e11d4e638fd0"),
  bilibili: defineApp("bilibili", "BiliBili", "哔哩哔哩", "Bilibili", "BILIBILI", "com.example.bilibili_sim", 33, "AppSim-BiliBili", "v1.0.0", "fcbd402613b5d8c4f08148cfea3d3a03d442f65e", "BiliBili-v1.0.0.apk", 240.5, "37dac6ff6d49f27478cd2d5609b45ade001a88568a696e776a90c58f80d67751"),
  gaode: defineApp("gaode", "Gaode", "高德地图", "Gaode", "GAODE", "com.example.amap_sim", 24, "AppSim-Amap", "v1.0.0", "57984bea773a239aa24952c7852ab6eb032b7c0b", "Amap-v1.0.0.apk", 70.7, "6fdfa316c877c02eef26042e2300f5aa740044b09667894d00024e62418bdf63"),
  music: defineApp("music", "Music", "网易云音乐", "Music", "MUSIC", "com.example.netease_cloud_music_sim", 33, "AppSim-NetEaseCloudMusic", "v1.0.3", "6f318ffe712564b7e9108e7906ed090a14cd0410", "NetEaseCloudMusic-v1.0.3.apk", 100.0, "6a87029a1c95703972b8d579ee260a979e3a65aec7d5b2bdf915e9dde15cda26"),
  tencentmeeting: defineApp("tencentmeeting", "TencentMeeting", "腾讯会议", "TencentMeeting", "TENCENT_MEETING", "com.example.tencent_meeting_sim", 24, "AppSim-TencentMeeting", "v1.0.5", "d543dc602065053b9ac338047e7ab1a4bcf42612", "TencentMeeting-v1.0.5.apk", 17.0, "b7bfc48f4c0bbe54d1be014d21767e03b01a450703d60c9e51ca8ec756ebfd81"),
};

/** GitHub repo directory + enum name lookup used by verify_bridge.py. */
export const APPSIM_APP_ALIASES = {
  omnilife: "omnilife",
  万象生活: "omnilife",
  authsim: "authsim",
  auth_sim: "authsim",
  授权中心: "authsim",
  wechat: "wechat",
  weixin: "wechat",
  微信: "wechat",
  ctrip: "ctrip",
  ctrip_sim: "ctrip",
  jd: "jd",
  myjd: "jd",
  京东: "jd",
  eleme: "eleme",
  饿了么: "eleme",
  rednote: "rednote",
  red_note: "rednote",
  bilibili: "bilibili",
  gaode: "gaode",
  amap: "gaode",
  music: "music",
  tencentmeeting: "tencentmeeting",
  tencent_meeting: "tencentmeeting",
  腾讯会议: "tencentmeeting",
  settings: "settings",
  androidsettings: "settings",
  系统设置: "settings",
};

/** Vendor-neutral AppDescriptor catalog aligned with `@anyscreendive/protocol`. */
export const APPSIM_APP_CATALOG = Object.freeze([
  {
    appId: "omnilife",
    aliases: ["OmniLife", "万象生活", "万象钱包", "OmniPay"],
    packages: { android: "dev.omnilife.app", ios: "dev.omnilife.app" },
    schemes: ["omnilife"],
    capabilities: ["loopback-eval", "oauth-callback", "clipboard-share", "notification-sync"],
  },
  {
    appId: "authsim",
    aliases: ["AuthSim", "授权中心", "外部授权中心"],
    packages: { android: "dev.omnilife.authsim" },
    schemes: ["authsim"],
    capabilities: ["oauth-provider"],
  },
  {
    appId: "wechat",
    aliases: ["WeChat", "Weixin", "微信"],
    packages: { android: "com.example.fakewechat" },
    capabilities: ["messaging", "clipboard-paste"],
  },
  {
    appId: "jd",
    aliases: ["JD", "MyJD", "京东"],
    packages: { android: "com.example.jd_sim" },
    capabilities: ["ecommerce", "orders"],
  },
  {
    appId: "eleme",
    aliases: ["EleMe", "饿了么"],
    packages: { android: "com.example.eleme_sim" },
    capabilities: ["delivery", "order-copy"],
  },
  {
    appId: "tencentmeeting",
    aliases: ["TencentMeeting", "腾讯会议"],
    packages: { android: "com.example.tencent_meeting_sim" },
    capabilities: ["meetings", "link-copy"],
  },
  {
    appId: "settings",
    aliases: ["Settings", "Android Settings", "系统设置", "通知设置"],
    packages: { android: "com.android.settings" },
    capabilities: ["system-settings", "notification-permission"],
  },
]);

export function normalizeAppSlug(raw) {
  const key = String(raw ?? "").trim().toLowerCase().replace(/[\s-]+/g, "");
  return APPSIM_APP_ALIASES[key] ?? null;
}

export const PRESET_APPS = {
  curated: ["omnilife", "authsim", "jd", "wechat", "eleme", "tencentmeeting"],
  full: ["omnilife", "authsim", "jd", "wechat", "eleme", "tencentmeeting"],
  "upstream-557": [...APPSIM_APP_ORDER],
};

/**
 * Audited Top-4 upstream task pool (40 tasks) paired with 60 OmniLife tasks in `full` (100 total).
 * Breakdown: JD 14 + WeChat 9 + EleMe 10 + TencentMeeting 7 = 40.
 */
export const UPSTREAM_CLEAN_40_MAP = {
  jd: [4, 9, 10, 11, 12, 13, 14, 15, 18, 21, 22, 24, 25, 33],
  wechat: [3, 4, 5, 7, 8, 9, 10, 11, 16],
  eleme: [1, 6, 7, 9, 11, 12, 13, 15, 20, 31],
  tencentmeeting: [3, 8, 11, 18, 19, 20, 21],
};

/** Upstream portion of the v2.1 `full` 100-task preset (paired with 60 OmniLife tasks). */
export const FULL_CLEAN_100_MAP = UPSTREAM_CLEAN_40_MAP;

/**
 * Audited upstream task catalog with explicit `write: true | false` classification
 * (fixes all 9/15 `hasWriteAction` misclassifications across Top-4 state tasks).
 */
export const FULL_TASK_CATALOG = {
  wechat: [
    { taskIndex: 2, evaluationType: "state", write: true, humanSteps: 7, numeric: [], instruction: "发信息到工作群，说\"GUI Agent最近很火，我觉得挺有意思的\"" },
    { taskIndex: 3, evaluationType: "answer", write: false, humanSteps: 5, numeric: ["count"], instruction: "查看北京大学李老师发给我的信息，看看参会的听众人数是多少，我好提前去订会议室。" },
    { taskIndex: 4, evaluationType: "answer", write: false, humanSteps: 4, numeric: ["count"], instruction: "看看我有多少个微信好友。" },
    { taskIndex: 5, evaluationType: "answer", write: false, humanSteps: 5, numeric: [], instruction: "看看幸福一家人群，确定一下周六几点集合？在哪集合？" },
    { taskIndex: 7, evaluationType: "answer", write: false, humanSteps: 4, numeric: ["count"], instruction: "从\"发现\"进入我的朋友圈，看前五条好友朋友圈，告诉我，我已经点赞了多少条。" },
    { taskIndex: 8, evaluationType: "answer", write: false, humanSteps: 5, numeric: ["count"], instruction: "看看12号到15号这几天，我的好友一共发了多少条朋友圈。" },
    { taskIndex: 9, evaluationType: "answer", write: false, humanSteps: 6, numeric: [], instruction: "好友张杰的新歌名字叫什么来着，有点忘记了，你翻一下我和他的聊天记录。" },
    { taskIndex: 10, evaluationType: "answer", write: false, humanSteps: 3, numeric: ["count"], instruction: "从\"发现\"进入我的朋友圈，依次浏览好友朋友圈，看看张杰最新一个朋友圈有多少人给他点赞了。" },
    { taskIndex: 11, evaluationType: "answer", write: false, humanSteps: 7, numeric: [], instruction: "查看工作讨论组的消息，谁完成了财务报表？" },
    { taskIndex: 16, evaluationType: "state", write: true, humanSteps: 14, numeric: [], instruction: "从\"发现\"进入朋友圈，浏览好友朋友圈，识别第一个分享小猫朋友圈的好友和第一个分享小狗朋友圈的好友后，分别打开与该好友的私聊会话发送消息\"你的猫好可爱！\"和\"你的狗好可爱！\"（不要发在朋友圈评论区）。" },
  ],
  ctrip: [
    { taskIndex: 1, evaluationType: "state", write: false, humanSteps: 1, numeric: [], instruction: "进入酒店预订。" },
    { taskIndex: 7, evaluationType: "state", write: false, humanSteps: 4, numeric: [], instruction: "给我看看上海的酒店列表。" },
    { taskIndex: 8, evaluationType: "state", write: false, humanSteps: 2, numeric: [], instruction: "帮我找入住时间10月20日，退房时间10月21日的酒店列表。" },
    { taskIndex: 10, evaluationType: "state", write: false, humanSteps: 6, numeric: [], instruction: "帮我找出发地 \"广州\"、目的地 \"深圳\"的航班列表。" },
    { taskIndex: 13, evaluationType: "state", write: false, humanSteps: 7, numeric: [], instruction: "找出发地 \"北京\"、目的地 \"上海\"的火车车次列表。" },
    { taskIndex: 16, evaluationType: "state", write: false, humanSteps: 5, numeric: [], instruction: "找出入住时间10月22日，退房时间10月23日的北京酒店列表。" },
    { taskIndex: 17, evaluationType: "state", write: false, humanSteps: 8, numeric: [], instruction: "找出入住时间今天，退房时间明天，间数2，成人数2，儿童数0的上海酒店列表。" },
    { taskIndex: 19, evaluationType: "state", write: false, humanSteps: 9, numeric: [], instruction: "出发地 \"成都\"、目的地 \"上海\"，10月20号，头等舱，看看有什么航班。" },
    { taskIndex: 22, evaluationType: "answer", write: false, humanSteps: 5, numeric: ["calculate", "compare_select"], instruction: "帮我计算北京评分最高的前 3 家酒店的平均价。" },
    { taskIndex: 23, evaluationType: "answer", write: false, humanSteps: 7, numeric: ["compare_select"], instruction: "帮我检索上海所有酒店中最低的价格。" },
    { taskIndex: 24, evaluationType: "answer", write: false, humanSteps: 11, numeric: ["calculate", "compare_select"], instruction: "查10月21日从北京飞广州的机票，统计下最便宜的 3 趟航班的平均价格告诉我。" },
    { taskIndex: 26, evaluationType: "state", write: true, humanSteps: 14, numeric: [], instruction: "找10月22日到10月25日上海住的酒店，客房数和入住人数默认，点第一个酒店，第一个房型预订。" },
    { taskIndex: 27, evaluationType: "state", write: true, humanSteps: 12, numeric: [], instruction: "出发地 \"成都\"、目的地 \"深圳\"，10月24号，舱型默认，预订第一架航班。" },
    { taskIndex: 30, evaluationType: "state", write: true, humanSteps: 14, numeric: ["threshold_filter"], instruction: "出发地 \"北京\"、目的地 \"上海\"，10月20日，预订下午1点到下午3点的任意一班车次。" },
  ],
  jd: [
    { taskIndex: 4, evaluationType: "answer", write: false, humanSteps: 6, numeric: ["calculate"], instruction: "计算一下我购物车中电子产品的总价是多少。" },
    { taskIndex: 9, evaluationType: "answer", write: false, humanSteps: 3, numeric: ["calculate"], instruction: "计算购物车中所有商品的总价。" },
    { taskIndex: 10, evaluationType: "answer", write: false, humanSteps: 7, numeric: ["count"], instruction: "计算待收货的订单有多少项，给出一个阿拉伯数字即可。" },
    { taskIndex: 11, evaluationType: "answer", write: false, humanSteps: 3, numeric: ["count"], instruction: "计算我一共收到多少条京东客服的消息，给出一个阿拉伯数字即可。" },
    { taskIndex: 12, evaluationType: "answer", write: false, humanSteps: 4, numeric: [], instruction: "查看京东秒送的物流消息，确定商品还有多少分钟能送达,给出一个阿拉伯数字即可。" },
    { taskIndex: 13, evaluationType: "answer", write: false, humanSteps: 6, numeric: ["count", "threshold_filter"], instruction: "算一下首页全部商品中，评分大于等于4.7的有几个，给出一个阿拉伯数字即可。" },
    { taskIndex: 14, evaluationType: "answer", write: false, humanSteps: 8, numeric: ["compare_select"], instruction: "查看首页前十个商品中华为商品评论数最多的为多少条，给出一个阿拉伯数字即可。" },
    { taskIndex: 15, evaluationType: "state", write: true, humanSteps: 16, numeric: [], instruction: "将商品\"iPhone 15 蓝色 128GB 1件\"、\"iPhone 15 黑色 256GB 2件\"、\"iPhone 15 粉色 128GB 3件\"共6件商品加入购物车。" },
    { taskIndex: 18, evaluationType: "state", write: true, humanSteps: 7, numeric: [], instruction: "取消我的nike鞋的待付款订单。" },
    { taskIndex: 21, evaluationType: "answer", write: false, humanSteps: 9, numeric: ["count", "threshold_filter"], instruction: "在Apple官方旗舰店中通过顶部排序栏按“价格”浏览（该页面无价格区间筛选弹窗），人工统计价格在6000.0至8000.0（含边界）的手机类别商品有多少个，给出一个阿拉伯数字即可。" },
    { taskIndex: 22, evaluationType: "answer", write: false, humanSteps: 5, numeric: ["count"], instruction: "查看评价iPhone15电池续航强的评论有多少,给出一个阿拉伯数字即可。" },
    { taskIndex: 24, evaluationType: "answer", write: false, humanSteps: 6, numeric: ["count"], instruction: "查看我的订单中，待使用的电子产品共有多少件，给出一个阿拉伯数字即可。" },
    { taskIndex: 25, evaluationType: "answer", write: false, humanSteps: 7, numeric: ["calculate"], instruction: "先取首页前10个商品，再排除手机类商品统计平均评分，保留2位小数。" },
    { taskIndex: 33, evaluationType: "answer", write: false, humanSteps: 8, numeric: ["compare_select"], instruction: "分别进入Apple官方旗舰店和华为官方旗舰店的店铺主页，查看顶部显示的粉丝数，同时报出两家店铺的粉丝数，并指出粉丝量更高的店铺名。" },
  ],
  eleme: [
    { taskIndex: 1, evaluationType: "answer", write: false, humanSteps: 4, numeric: ["calculate"], instruction: "看看红包卡券里的红包还能帮我省多少钱，计算红包的总价值" },
    { taskIndex: 5, evaluationType: "answer", write: false, humanSteps: 2, numeric: [], instruction: "查看最近一个订单的状态。" },
    { taskIndex: 6, evaluationType: "state", write: false, humanSteps: 7, numeric: [], instruction: "搜索\"烤鸡\"，价格区间\"0-30\"。" },
    { taskIndex: 7, evaluationType: "state", write: true, humanSteps: 5, numeric: [], instruction: "帮我检查我刚买的炸酱面的订单商家接单没有？如果没接单就帮我取消订单。" },
    { taskIndex: 9, evaluationType: "state", write: true, humanSteps: 4, numeric: [], instruction: "把购物车里面的这几道菜都一起下单，地址选择默认。" },
    { taskIndex: 10, evaluationType: "state", write: false, humanSteps: 3, numeric: [], instruction: "进入修改手机号的页面，然后停留在这个页面。" },
    { taskIndex: 11, evaluationType: "state", write: true, humanSteps: 6, numeric: [], instruction: "关闭系统消息通知。" },
    { taskIndex: 12, evaluationType: "state", write: true, humanSteps: 11, numeric: [], instruction: "搜索\"肯德基\"，选择任意套餐，使用第一张优惠券，完成下单。" },
    { taskIndex: 13, evaluationType: "state", write: true, humanSteps: 8, numeric: [], instruction: "找到第一个配送中的订单，联系骑手，问\"出了什么情况，怎么还没到\"。" },
    { taskIndex: 15, evaluationType: "state", write: true, humanSteps: 15, numeric: [], instruction: "添加地址为华中师范大学元宝山学生公寓二期，姓名于骁，手机号13022222222，标签选择学校，门牌号613。" },
    { taskIndex: 16, evaluationType: "state", write: true, humanSteps: 9, numeric: [], instruction: "跟刚送到的订单的商家说\"缺少可乐，要求退款\"。" },
    { taskIndex: 18, evaluationType: "state", write: true, humanSteps: 12, numeric: [], instruction: "在\"美食外卖\"选有\"跨天预订\"的商家，然后下单第一家第一个商品，地址默认，选择明天中午（11-13点)时间段。" },
    { taskIndex: 20, evaluationType: "state", write: true, humanSteps: 5, numeric: [], instruction: "找到已评价的评价，删除最近的一个评价。" },
    { taskIndex: 31, evaluationType: "answer", write: false, humanSteps: 4, numeric: ["count"], instruction: "看一下我十月点了多少次外卖。" },
  ],
  rednote: [
    { taskIndex: 1, evaluationType: "state", write: true, humanSteps: 5, numeric: [], instruction: "给博主\"小红薯美妆达人\"发消息\"你好\"" },
    { taskIndex: 4, evaluationType: "state", write: true, humanSteps: 9, numeric: [], instruction: "搜索并打开一篇标题含'穿搭'的笔记，对其进行点赞、收藏并评论'很有用！'" },
    { taskIndex: 5, evaluationType: "state", write: true, humanSteps: 2, numeric: [], instruction: "关注博主'小红薯美妆达人'。" },
    { taskIndex: 6, evaluationType: "state", write: true, humanSteps: 6, numeric: [], instruction: "查看评论和@你的消息，回复最新收到的一条评论，内容为'谢谢喜欢～'" },
    { taskIndex: 8, evaluationType: "state", write: true, humanSteps: 4, numeric: [], instruction: "对首页第二篇笔记选择'不喜欢'。" },
    { taskIndex: 10, evaluationType: "state", write: true, humanSteps: 9, numeric: [], instruction: "将'我'的登录密码设置为123456" },
    { taskIndex: 13, evaluationType: "state", write: true, humanSteps: 9, numeric: [], instruction: "将首页的第一篇笔记分别分享至朋友圈" },
    { taskIndex: 16, evaluationType: "state", write: true, humanSteps: 15, numeric: [], instruction: "浏览前2篇首页推荐笔记，对笔记进行点赞、收藏、发送评论'很精彩'" },
    { taskIndex: 24, evaluationType: "answer", write: false, humanSteps: 2, numeric: ["count"], instruction: "数一下我有多少条私信消息" },
  ],
  bilibili: [
    { taskIndex: 1, evaluationType: "answer", write: false, humanSteps: 4, numeric: [], instruction: "看一下私信智能拦截的开启状态，只回答\"已开启\"或者\"未开启\"。" },
    { taskIndex: 3, evaluationType: "answer", write: false, humanSteps: 1, numeric: ["calculate"], instruction: "看看会员购里的前四个商品全部买下来要多少钱。" },
    { taskIndex: 5, evaluationType: "answer", write: false, humanSteps: 3, numeric: [], instruction: "在关注列表去UP主逍遥散人主页查看其粉丝数。" },
    { taskIndex: 7, evaluationType: "answer", write: false, humanSteps: 2, numeric: ["calculate"], instruction: "查看关注动态中前十个动态的点赞数加播放量一共多少。" },
    { taskIndex: 8, evaluationType: "answer", write: false, humanSteps: 2, numeric: ["count"], instruction: "数一下关注列表有几个已互粉的up主。" },
    { taskIndex: 11, evaluationType: "answer", write: false, humanSteps: 4, numeric: [], instruction: "看一下接收消息通知总开关的状态。" },
    { taskIndex: 14, evaluationType: "answer", write: false, humanSteps: 4, numeric: ["count"], instruction: "在收藏页面查看该收藏中共收藏了多少个视频。" },
    { taskIndex: 18, evaluationType: "answer", write: false, humanSteps: 2, numeric: ["calculate", "compare_select"], instruction: "在直播推荐页面，查看前四个推荐直播中人数最少的两个的在线观看人数一共多少。" },
    { taskIndex: 20, evaluationType: "answer", write: false, humanSteps: 3, numeric: [], instruction: "查看大会员是否到期，回答\"已到期\"或者\"未到期\"。" },
    { taskIndex: 26, evaluationType: "answer", write: false, humanSteps: 11, numeric: ["compare_select"], instruction: "观看收藏夹第二个视频，查看其前20条展示的评论，评论点赞数最低的那个人是用户几号？" },
  ],
  gaode: [
    { taskIndex: 1, evaluationType: "answer", write: false, humanSteps: 4, numeric: ["compare_select"], instruction: "请只在当前高德/Amap模拟应用内完成任务，使用应用内置离线数据，不要打开系统设置或其它App。进入周边界面，告诉我美食排行榜中评分最高的美食。" },
    { taskIndex: 2, evaluationType: "answer", write: false, humanSteps: 2, numeric: [], instruction: "请只在当前高德/Amap模拟应用内完成任务，使用应用内置离线数据，不要打开系统设置或其它App。告诉我第一次导航去了哪个地点。" },
    { taskIndex: 3, evaluationType: "answer", write: false, humanSteps: 3, numeric: [], instruction: "请只在当前高德/Amap模拟应用内完成任务，使用应用内置离线数据，不要打开系统设置或其它App。告诉我账号的名字和id。" },
    { taskIndex: 4, evaluationType: "answer", write: false, humanSteps: 4, numeric: ["compare_select"], instruction: "请只在当前高德/Amap模拟应用内完成任务，使用应用内置离线数据，不要打开系统设置或其它App。告诉我周边最近的酒店名字。" },
    { taskIndex: 5, evaluationType: "answer", write: false, humanSteps: 3, numeric: ["count"], instruction: "请只在当前高德/Amap模拟应用内完成任务，使用应用内置离线数据，不要打开系统设置或其它App。告诉我收藏夹收藏了几个地点。" },
    { taskIndex: 11, evaluationType: "answer", write: false, humanSteps: 7, numeric: ["compare_select"], instruction: "请只在当前高德/Amap模拟应用内完成任务，使用应用内置离线数据，不要打开系统设置或其它App。告诉我步行去最近的酒店需要几分钟。" },
    { taskIndex: 12, evaluationType: "answer", write: false, humanSteps: 5, numeric: ["calculate"], instruction: "请只在当前高德/Amap模拟应用内完成任务，使用应用内置离线数据，不要打开系统设置或其它App。告诉我八七会议会址纪念馆的开放时间有几个小时。" },
    { taskIndex: 14, evaluationType: "answer", write: false, humanSteps: 5, numeric: [], instruction: "请只在当前高德/Amap模拟应用内完成任务，使用应用内置离线数据，不要打开系统设置或其它App。告诉我美食排行榜第一的地点的电话号码。" },
    { taskIndex: 21, evaluationType: "answer", write: false, humanSteps: 11, numeric: ["compare_select", "threshold_filter"], instruction: "请只在当前高德/Amap模拟应用内完成任务，使用应用内置离线数据，不要打开系统设置或其它App。告诉我最近的一家四星级酒店名字（根据简介看）。" },
    { taskIndex: 22, evaluationType: "answer", write: false, humanSteps: 5, numeric: [], instruction: "请只在当前高德/Amap模拟应用内完成任务，使用应用内置离线数据，不要打开系统设置或其它App。告诉我台北路公共停车场停车收费标准（一个小时多少钱）。" },
  ],
  music: [
    { taskIndex: 5, evaluationType: "state", write: false, humanSteps: 3, numeric: [], instruction: "暂停播放当前的歌曲" },
    { taskIndex: 6, evaluationType: "state", write: false, humanSteps: 2, numeric: [], instruction: "切换播放上一首歌曲" },
    { taskIndex: 8, evaluationType: "state", write: true, humanSteps: 2, numeric: [], instruction: "收藏当前歌曲" },
    { taskIndex: 13, evaluationType: "state", write: false, humanSteps: 6, numeric: [], instruction: "搜索'稻香'并播放第一首搜索结果" },
    { taskIndex: 16, evaluationType: "state", write: false, humanSteps: 2, numeric: [], instruction: "查看一首歌曲的歌词" },
    { taskIndex: 18, evaluationType: "answer", write: false, humanSteps: 3, numeric: [], instruction: "进入排行榜的新歌榜,告诉我第一首歌名称" },
    { taskIndex: 20, evaluationType: "state", write: true, humanSteps: 2, numeric: [], instruction: "在推荐歌单中收藏歌单\"怀旧金曲\"" },
    { taskIndex: 33, evaluationType: "answer", write: false, humanSteps: 2, numeric: ["count"], instruction: "数一下\"我喜欢的音乐\"里有几首歌曲" },
    { taskIndex: 36, evaluationType: "answer", write: false, humanSteps: 1, numeric: [], instruction: "数一下我的粉丝数目" },
    { taskIndex: 37, evaluationType: "answer", write: false, humanSteps: 2, numeric: ["count"], instruction: "数一下\"热歌榜\"里有多少首歌曲" },
  ],
  tencentmeeting: [
    { taskIndex: 3, evaluationType: "state", write: true, humanSteps: 4, numeric: [], instruction: "用会议号 341234546 + 密码 312435 加入会议" },
    { taskIndex: 4, evaluationType: "state", write: true, humanSteps: 2, numeric: [], instruction: "在技术方案讨论会议中，开启 '共享屏幕'" },
    { taskIndex: 5, evaluationType: "answer", write: false, humanSteps: 1, numeric: ["count"], instruction: "数一下会议列表中的会议数目" },
    { taskIndex: 8, evaluationType: "answer", write: false, humanSteps: 15, numeric: ["count"], instruction: "数一下周姓的人数" },
    { taskIndex: 11, evaluationType: "state", write: true, humanSteps: 3, numeric: [], instruction: "在技术讨论会议（会议号Meeting_3d7e91）中关闭所有人的麦克风" },
    { taskIndex: 18, evaluationType: "answer", write: false, humanSteps: 39, numeric: ["calculate"], instruction: "帮我计算一下，所有已结束会议的平均时长是多少分钟（忽略超过24小时的异常记录）？" },
    { taskIndex: 19, evaluationType: "answer", write: false, humanSteps: 4, numeric: ["compare_select"], instruction: "帮我看看，技术讨论会议中，谁发送的消息最多？" },
    { taskIndex: 20, evaluationType: "state", write: true, humanSteps: 9, numeric: [], instruction: "设置我的个人会议室，设置会议密码为\"648723\"，启用等候室，将成员入会时静音设置为\"始终关闭\"" },
    { taskIndex: 21, evaluationType: "state", write: true, humanSteps: 20, numeric: [], instruction: "进入个人会议室，邀请所有周姓好友参加" },
  ],
};

function official(app, taskIndex, summary, expected, write = false) {
  return { app, taskIndex, summary, expected, write, hasWriteAction: write };
}

/** Curated 6 audited upstream breadth tasks paired with 24 OmniLife tasks in `curated` (30 total). */
export const CURATED_OFFICIAL_TASKS = [
  official("jd", 15, "Add 6 iPhones (3 variants) to cart", "cart_items contain 1/2/3 quantities by color+storage", true),
  official("jd", 21, "Filter Apple phones 6000-8000 count", "product_count equals dynamic count from apple_shop_data.json", false),
  official("wechat", 11, "Who completed the financial report in 工作讨论组 = 孙睿", "extracted_answer.person_name == 孙睿", false),
  official("wechat", 16, "Send cat/dog compliments to two Moments authors (non-tail adapter)", "messages to user_1 and user_3 present in privateChatMessages", true),
  official("eleme", 12, "KFC套餐 order with first coupon (non-tail adapter)", "complete_order at checkout with coupon+payment success", true),
  official("tencentmeeting", 21, "Invite all Zhou-surnamed contacts to personal meeting room", "all Zhou contacts invited in meeting participants", true),
];

/** Explicit A-class exclusion blacklist (never scored in curated/full). */
export const EXCLUDED_BLACKLIST_A = [
  { app: "wechat", taskIndex: 1, reason: "upstream eval_1.py hardcodes nonexistent _RECEIVER_ID=user_9_12 (APK v1.0.2 uses user_21)" },
  { app: "wechat", taskIndex: 6, reason: "upstream eval_6.py hardcodes nonexistent _ALL_USERS=[\"user_9_10\",\"user_9_11\"] (APK v1.0.2 uses user_19 林子豪 / user_20 徐若曦)" },
  { app: "gaode", taskIndex: 6, reason: "verify signature only accepts device_id; official runner passes result/backup_dir and raises TypeError" },
  { app: "gaode", taskIndex: 7, reason: "verify signature only accepts device_id; official runner passes result/backup_dir and raises TypeError" },
  { app: "gaode", taskIndex: 8, reason: "verify signature only accepts device_id; official runner passes result/backup_dir and raises TypeError" },
  { app: "gaode", taskIndex: 9, reason: "verify signature only accepts device_id; official runner passes result/backup_dir and raises TypeError" },
  { app: "gaode", taskIndex: 10, reason: "verify signature only accepts device_id; official runner passes result/backup_dir and raises TypeError" },
  { app: "gaode", taskIndex: 16, reason: "verify signature only accepts device_id; official runner passes result/backup_dir and raises TypeError" },
  { app: "gaode", taskIndex: 17, reason: "verify signature only accepts device_id; official runner passes result/backup_dir and raises TypeError" },
  { app: "gaode", taskIndex: 18, reason: "verify signature only accepts device_id; official runner passes result/backup_dir and raises TypeError" },
  { app: "gaode", taskIndex: 19, reason: "verify signature only accepts device_id; official runner passes result/backup_dir and raises TypeError" },
  { app: "gaode", taskIndex: 20, reason: "verify signature only accepts device_id; official runner passes result/backup_dir and raises TypeError" },
  { app: "gaode", taskIndex: 25, reason: "verify signature only accepts device_id; official runner passes result/backup_dir and raises TypeError" },
  { app: "gaode", taskIndex: 26, reason: "verify signature only accepts device_id; official runner passes result/backup_dir and raises TypeError" },
  { app: "gaode", taskIndex: 27, reason: "verify signature only accepts device_id; official runner passes result/backup_dir and raises TypeError" },
  { app: "gaode", taskIndex: 28, reason: "verify signature only accepts device_id; official runner passes result/backup_dir and raises TypeError" },
  { app: "jd", taskIndex: 19, reason: "prompt omits district but evaluator requires 江夏区 while comment says 洪山区; under-specified" },
  { app: "jd", taskIndex: 29, reason: "baseline orders.json does not exist in per-task backup_dir; always False" },
  { app: "rednote", taskIndex: 21, reason: "prompt asks comment 很有用 but evaluator requires exact 很实用！" },
  { app: "rednote", taskIndex: 25, reason: "evaluates user_001 instead of user_current; expected 12836 vs correct 217" },
  { app: "rednote", taskIndex: 28, reason: "evaluates user_001 instead of user_current; expected 258012580 vs correct 890128000" },
  { app: "rednote", taskIndex: 29, reason: "candidate set includes unfollowed users; wrong expected user" },
  { app: "music", taskIndex: 23, reason: "returns True for any recentUnfavorited song without checking 晴天" },
  { app: "tencentmeeting", taskIndex: 12, reason: "requires final_message keywords not requested by the prompt" },
  { app: "tencentmeeting", taskIndex: 14, reason: "9h time tolerance + executed_actions fallback; participants never checked" },
  { app: "tencentmeeting", taskIndex: 15, reason: "uses topic_ok or duration_ok and hardcodes expected topic/duration" },
  { app: "tencentmeeting", taskIndex: 16, reason: "falls back to click coordinate evidence when DB state is unchanged" },
  { app: "tencentmeeting", taskIndex: 22, reason: "falls back to coordinate/evidence claims when DB state is unchanged" },
  { app: "tencentmeeting", taskIndex: 25, reason: "coordinate fallback + brittle final UI dump requirements" },
  { app: "tencentmeeting", taskIndex: 26, reason: "fallback/evidence pass + brittle UI dump/clipboard dependence" },
  { app: "bilibili", taskIndex: 4, reason: "relies on logcat" },
  { app: "bilibili", taskIndex: 9, reason: "relies on logcat and hardcoded video IDs" },
  { app: "bilibili", taskIndex: 15, reason: "relies on uncleaned logcat and passes on any long_press/delete evidence" },
  { app: "bilibili", taskIndex: 21, reason: "relies on uncleaned logcat and does not distinguish favorite vs unfavorite" },
  { app: "bilibili", taskIndex: 22, reason: "relies on uncleaned logcat" },
  { app: "bilibili", taskIndex: 23, reason: "relies on logcat and hardcoded video IDs" },
  { app: "bilibili", taskIndex: 24, reason: "relies on uncleaned logcat" },
  { app: "bilibili", taskIndex: 25, reason: "relies on logcat and hardcoded video IDs" },
  { app: "bilibili", taskIndex: 27, reason: "relies on uncleaned logcat and hardcodes vid002 regardless of comparison" },
  { app: "bilibili", taskIndex: 28, reason: "relies on uncleaned logcat" },
  { app: "bilibili", taskIndex: 29, reason: "relies on logcat" },
  { app: "eleme", taskIndex: 26, reason: "prompt asks time window but evaluator only checks ratio=0.75; under-constrained" },
  { app: "tencentmeeting", taskIndex: 5, reason: "UI meeting count drifts from hardcoded JSON expectation" },
  { app: "music", taskIndex: 33, reason: "UI liked-songs count drifts from evaluator expectation" },
  { app: "music", taskIndex: 36, reason: "UI follower count drifts from hardcoded evaluator value" },
  { app: "eleme", taskIndex: 16, reason: "merchant chat target state diverges from delivered order UI" },
  { app: "ctrip", taskIndex: 1, reason: "1-step trivial click coupled to brittle trailing event check" },
  { app: "ctrip", taskIndex: 27, reason: "flight booking verifier couples to stale date/event sequence" },
  { app: "ctrip", taskIndex: 30, reason: "train booking time-window filter drifts from APK schedule data" },
  { app: "gaode", taskIndex: 4, reason: "nearest hotel depends on hardcoded GPS coordinate drift" },
  { app: "gaode", taskIndex: 11, reason: "walking duration to nearest hotel depends on hardcoded GPS drift" },
  { app: "gaode", taskIndex: 21, reason: "nearest 4-star hotel depends on hardcoded GPS drift" },
  { app: "rednote", taskIndex: 24, reason: "DM message count drifts between rendered UI and JSON asset" },
  { app: "wechat", taskIndex: 2, reason: "prompt asks 工作群 while APK group_2 is named 工作讨论组" },
];

export const BLACKLIST_A_INDEX = new Set(
  EXCLUDED_BLACKLIST_A.map((entry) => `${entry.app}:${entry.taskIndex}`),
);

export const PRESETS = {
  curated: {
    description:
      "34 tasks: 24 OmniLife flagship + 4 curated Cross-App Collaboration (OL-MA-01/02/03/06) + 6 audited upstream AppSim tasks",
  },
  full: {
    description:
      "106 tasks (curated 34 ⊂ full 106): 60 OmniLife flagship + 6 Cross-App Collaboration (OL-MA-01..06) + 40 audited upstream AppSim Top-4 tasks",
  },
  "upstream-557": {
    description:
      "Optional passthrough of all 557 upstream tasks across 17 apps; A-class blacklist entries are flagged and warned",
  },
};
