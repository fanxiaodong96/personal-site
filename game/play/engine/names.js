/**
 * 名称库：国籍、地区、人名、队名构成
 *
 * 只放「名字」，不放数值——数值（实力、身价）在 world.js 由种子推导。
 * 这样换皮、本地化、加国家都不用碰引擎逻辑。
 */

/** 篮球强国 + 各自可选地区。地区用于注册时选「你的俱乐部在哪」。 */
export const COUNTRIES = [
  {
    id: "CN", name: "中国", weight: 10,
    regions: ["华北", "华东", "华南", "华中", "东北", "西南", "西北"],
    places: ["北京", "上海", "广州", "深圳", "杭州", "南京", "成都", "重庆", "武汉", "西安", "沈阳", "青岛", "天津", "长沙", "厦门"],
    surname: ["王", "李", "张", "刘", "陈", "杨", "赵", "黄", "周", "吴", "徐", "孙", "马", "朱", "胡", "郭", "何", "高", "林", "郑"],
    given: ["浩然", "子轩", "一鸣", "俊杰", "天佑", "嘉豪", "宇航", "志强", "文博", "晨阳", "明轩", "皓宇", "睿哲", "振东", "书航", "力扬", "劲松", "博涛"],
  },
  {
    id: "US", name: "美国", weight: 10,
    regions: ["东北部", "中西部", "南部", "西部", "太平洋沿岸"],
    places: ["波士顿", "芝加哥", "休斯敦", "菲尼克斯", "西雅图", "丹佛", "亚特兰大", "达拉斯", "波特兰", "新奥尔良", "底特律", "孟菲斯", "克利夫兰", "萨克拉门托"],
    surname: ["Johnson", "Williams", "Brown", "Davis", "Miller", "Wilson", "Moore", "Taylor", "Anderson", "Thomas", "Jackson", "White", "Harris", "Martin", "Thompson", "Young", "King", "Wright"],
    given: ["Marcus", "DeShawn", "Tyler", "Brandon", "Jamal", "Kevin", "Andre", "Malik", "Terrence", "Derrick", "Curtis", "Reggie", "Victor", "Sean", "Dante", "Cole"],
  },
  {
    id: "ES", name: "西班牙", weight: 7,
    regions: ["加泰罗尼亚", "马德里", "安达卢西亚", "瓦伦西亚", "巴斯克"],
    places: ["巴塞罗那", "马德里", "瓦伦西亚", "塞维利亚", "毕尔巴鄂", "萨拉戈萨", "马拉加", "穆尔西亚"],
    surname: ["García", "Martínez", "López", "Sánchez", "Romero", "Navarro", "Torres", "Ramírez", "Gil", "Serrano", "Molina", "Castro"],
    given: ["Álvaro", "Javier", "Sergio", "Iván", "Raúl", "Marc", "Pau", "Rudy", "Juan", "Carlos", "Diego", "Adrián"],
  },
  {
    id: "LT", name: "立陶宛", weight: 6,
    regions: ["维尔纽斯", "考纳斯", "克莱佩达", "希奥利艾"],
    places: ["维尔纽斯", "考纳斯", "克莱佩达", "希奥利艾", "帕涅韦日斯", "阿里图斯"],
    surname: ["Jankūnas", "Kazlauskas", "Petraitis", "Šernas", "Butkevičius", "Urbonas", "Vaitkus", "Žukauskas", "Paulauskas", "Stankevičius"],
    given: ["Lukas", "Mantas", "Tadas", "Rokas", "Domas", "Eimantas", "Arnoldas", "Giedrius", "Nerijus", "Artūras"],
  },
  {
    id: "FR", name: "法国", weight: 6,
    regions: ["法兰西岛", "奥弗涅", "普罗旺斯", " Occitanie", "大东部"],
    places: ["巴黎", "里昂", "马赛", "波尔多", "里尔", "图卢兹", "南锡", "斯特拉斯堡"],
    surname: ["Dubois", "Moreau", "Laurent", "Girard", "Muller", "Lefèvre", "Mercier", "Bonnet", "Chevalier", "Leroy"],
    given: ["Antoine", "Julien", "Nicolas", "Florian", "Baptiste", "Rémi", "Théo", "Olivier", "Vincent", "Amadou"],
  },
  {
    id: "AR", name: "阿根廷", weight: 6,
    regions: ["布宜诺斯艾利斯", "科尔多瓦", "圣菲", "门多萨", "图库曼"],
    places: ["布宜诺斯艾利斯", "科尔多瓦", "罗萨里奥", "门多萨", "圣菲", "萨尔塔"],
    surname: ["González", "Rodríguez", "Fernández", "Giannini", "Peralta", "Sosa", "Demichelis", "Campazzo", "Deck", "Vildoza"],
    given: ["Facundo", "Nicolás", "Emmanuel", "Gabriel", "Matías", "Leandro", "Sebastián", "Bruno", "Laprovittola", "Patricio"],
  },
  {
    id: "RS", name: "塞尔维亚", weight: 6,
    regions: ["贝尔格莱德", "伏伊伏丁那", "尼什", "克拉古耶瓦茨"],
    places: ["贝尔格莱德", "尼什", "诺维萨德", "克拉古耶瓦茨", "苏博蒂察"],
    surname: ["Jović", "Petrović", "Nikolić", "Marković", "Đokić", "Bogdanović", "Kalinić", "Teodosić", "Rivera", "Lukić"],
    given: ["Nikola", "Stefan", "Aleksa", "Ognjen", "Vasilije", "Dušan", "Miloš", "Nemanja", "Filip", "Uroš"],
  },
  {
    id: "AU", name: "澳大利亚", weight: 6,
    regions: ["新南威尔士", "维多利亚", "昆士兰", "西澳", "南澳"],
    places: ["悉尼", "墨尔本", "布里斯班", "珀斯", "阿德莱德", "堪培拉", "黄金海岸"],
    surname: ["Smith", "Ryan", "Andrews", "Hughes", "Cook", "Rogers", "Stevens", "Murphy", "Patty", "Green"],
    given: ["Matthew", "Josh", "Aron", "Dante", "Matisse", "Joey", "Cade", "Lachlan", "Rhys", "Sam"],
  },
  {
    id: "GR", name: "希腊", weight: 5,
    regions: ["阿提卡", "塞萨洛尼基", "伯罗奔尼撒", "克里特"],
    places: ["雅典", "塞萨洛尼基", "帕特雷", "伊拉克利翁", "拉里萨"],
    surname: ["Papadopoulos", "Georgiou", "Nikolaou", "Dimitriou", "Ioannou", "Kostas", "Vasileiadis", "Sloukas", "Zisis"],
    given: ["Thanasis", "Kostas", "Nikos", "Giannis", "Dinos", "Sofoklis", "Panagiotis", "Evangelos", "Charalampos"],
  },
  {
    id: "BR", name: "巴西", weight: 5,
    regions: ["圣保罗", "里约", "米纳斯", "巴伊亚", "南里奥格兰德"],
    places: ["圣保罗", "里约热内卢", "贝洛奥里藏特", "萨尔瓦多", "阿雷格里港", "巴西利亚"],
    surname: ["Silva", "Santos", "Oliveira", "Souza", "Costa", "Pereira", "Almeida", "Nenê", "Huertas"],
    given: ["Bruno", "Caio", "Diego", "Marcelinho", "Vitor", "Gabriel", "Lucas", "Rafa", "Georginho", "Felipe"],
  },
  {
    id: "CA", name: "加拿大", weight: 5,
    regions: ["安大略", "魁北克", "不列颠哥伦比亚", "阿尔伯塔"],
    places: ["多伦多", "蒙特利尔", "温哥华", "卡尔加里", "渥太华", "魁北克城"],
    surname: ["Tremblay", "Gagnon", "Roy", "Bouchard", "Carter", "Hayward", "Lindgren", "Durant"],
    given: ["Étienne", "Mathieu", "Xavier", "Dwight", "KJ", "Shaquille", "Oshane", "Thomas"],
  },
  {
    id: "DE", name: "德国", weight: 5,
    regions: ["巴伐利亚", "北威州", "柏林", "黑森", "萨克森"],
    places: ["慕尼黑", "柏林", "科隆", "法兰克福", "汉堡", "乌尔姆", "波恩"],
    surname: ["Müller", "Schmidt", "Wagner", "Beck", "Bonga", "Voigtmann", "Thiemann", "Lo"],
    given: ["Franz", "Isaac", "Johannes", "Maodo", "Andreas", "Daniel", "Nils", "Justus"],
  },
  {
    id: "TR", name: "土耳其", weight: 4,
    regions: ["伊斯坦布尔", "安卡拉", "伊兹密尔", "布尔萨"],
    places: ["伊斯坦布尔", "安卡拉", "伊兹密尔", "布尔萨", "阿达纳"],
    surname: ["Yılmaz", "Kaya", "Demir", "Şahin", "Çetin", "Özdemir", "Arslan", "Osman"],
    given: ["Cedi", "Furkan", "Şehmus", "Onuralp", "Melih", "Ercan", "Barış", "Kaan"],
  },
  {
    id: "IT", name: "意大利", weight: 4,
    regions: ["伦巴第", "拉齐奥", "艾米利亚", "威尼托", "皮埃蒙特"],
    places: ["米兰", "罗马", "博洛尼亚", "威尼斯", "都灵", "那不勒斯", "特拉帕尼"],
    surname: ["Rossi", "Russo", "Ferrari", "Esposito", "Bianchi", "Melli", "Polonara", "Spissu"],
    given: ["Simone", "Marco", "Nicolò", "Achille", "Stefano", "Lorenzo", "Giampaolo", "Andrea"],
  },
  {
    id: "HR", name: "克罗地亚", weight: 4,
    regions: ["萨格勒布", "斯普利特", "里耶卡", "扎达尔"],
    places: ["萨格勒布", "斯普利特", "里耶卡", "扎达尔", "锡萨克"],
    surname: ["Horvat", "Kovačević", "Babić", "Marić", "Šarić", "Zorić", "Ivankov"],
    given: ["Dario", "Bojan", "Roko", "Luka", "Ivan", "Marko", "Ante", "Dino"],
  },
  {
    id: "PH", name: "菲律宾", weight: 3,
    regions: ["马尼拉", "宿务", "达沃", "布拉坎"],
    places: ["马尼拉", "宿务", "达沃", "奎松城", "帕西格"],
    surname: ["Santos", "Reyes", "Cruz", "Bautista", "Ocampo", "Casio", "Tang"],
    given: ["Jordan", "Kobe", "Raymar", "Scottie", "Justin", "Calvin", "Alfonso"],
  },
  {
    id: "KR", name: "韩国", weight: 3,
    regions: ["首尔", "釜山", "大邱", "仁川", "蔚山"],
    places: ["首尔", "釜山", "大邱", "仁川", "水原", "昌原"],
    surname: ["金", "李", "朴", "崔", "郑", "姜", "赵", "尹", "张", "韩"],
    given: ["志勋", "秀浩", "敏赫", "宰焕", "东贤", "成坤", "宇彬", "贤重"],
  },
  {
    id: "JP", name: "日本", weight: 3,
    regions: ["关东", "关西", "中部", "北海道", "九州"],
    places: ["东京", "大阪", "横滨", "名古屋", "札幌", "福冈", "冲绳"],
    surname: ["渡边", "井上", "木村", "林", "斋藤", "Chase", "富坚", "马场雄大"],
    given: ["翔太", "大辉", "拓海", "琉生", "枫", "阳斗", "新", "贵晃"],
  },
  {
    id: "NG", name: "尼日利亚", weight: 3,
    regions: ["拉各斯", "阿布贾", "卡诺", "伊巴丹"],
    places: ["拉各斯", "阿布贾", "卡杜纳", "哈科特港"],
    surname: ["Okafor", "Adeyemi", "Nwosu", "Eze", "Balogun", "Okoro", "Uzoh"],
    given: ["Chimezie", "Jordan", "Michael", "Sadiq", "Emeka", "Tolu", "Ifeanyi"],
  },
  {
    id: "SI", name: "斯洛文尼亚", weight: 3,
    regions: ["卢布尔雅那", "马里博尔", "采列", "科佩尔"],
    places: ["卢布尔雅那", "马里博尔", "采列", "克拉尼"],
    surname: ["Kovač", "Novak", "Horvat", "Prepelič", "Murić", "Šmuc"],
    given: ["Luka", "Goran", "Edi", "Aleksander", "Žan", "Vlatko"],
  },
  {
    id: "MX", name: "墨西哥", weight: 2,
    regions: ["墨西哥城", "哈利斯科", "新莱昂", "普埃布拉"],
    places: ["墨西哥城", "瓜达拉哈拉", "蒙特雷", "普埃布拉", "墨西卡利"],
    surname: ["Hernández", "Ramírez", "Gutiérrez", "Aguirre", "Jurado", "Stoll"],
    given: ["Gustavo", "Jorge", "Ómar", "Daniel", "Alex", "Luis"],
  },
  {
    id: "NZ", name: "新西兰", weight: 2,
    regions: ["奥克兰", "惠灵顿", "坎特伯雷", "北地"],
    places: ["奥克兰", "惠灵顿", "克赖斯特彻奇", "哈密尔顿"],
    surname: ["Walker", "Brown", "Ngata", "Tuilagi", "Perofsky", "Anaru"],
    given: ["Finlay", "Toopi", "Kaleena", "Sam", "Isaiah", "Dion"],
  },
  {
    id: "UA", name: "乌克兰", weight: 2,
    regions: ["基辅", "哈尔科夫", "敖德萨", "利沃夫"],
    places: ["基辅", "哈尔科夫", "敖德萨", "利沃夫", "第聂伯"],
    surname: ["Shevchenko", "Bondar", "Tkachenko", "Kravets", "Mikhailyuk", "Pustovyi"],
    given: ["Oleksandr", "Dmytro", "Ihor", "Sviatoslav", "Artem", "Maxym"],
  },
  {
    id: "PL", name: "波兰", weight: 2,
    regions: ["马佐夫舍", "西里西亚", "小波兰", "波美拉尼亚"],
    places: ["华沙", "克拉科夫", "弗罗茨瓦夫", "格但斯克", "波兹南"],
    surname: ["Nowak", "Kowalski", "Wiśniewski", "Wójcik", "Sokołowski", "Ponitka"],
    given: ["Aleksander", "Jeremy", "Przemysław", "Mateusz", "Jakub", "Dominik"],
  },
];

/** 队名后缀（球队气质词）。和地名组合出俱乐部名。 */
export const TEAM_WORDS = [
  "猛龙", "潮汐", "铁砧", "烽火", "山猫", "海燕", "雷霆", "熔炉", "白桦", "猎户",
  "石楠", "赤狐", "苍鹭", "巨杉", "寒霜", "旭日", "深渊", "磐石", "流星", "荒原",
  "蜂鸟", "雪豹", "灯塔", "号角", "青峰", "漩涡", "铜矿", "古榕", "夜枭", "长风",
  "骏骥", "破晓", "孤舟", "烈马", "玄铁", "沃野", "惊雷", "密林", "危墙", "涌泉",
];

/** 教练常用姓（复用国家姓氏库，此项用于市场展示时补充多样性） */
export const COACH_TITLES = ["教头", "主帅", "战术师", "青训总监", "体能教练", "防守协调员"];

/* ---------------- 便捷导出 ---------------- */

export const COUNTRY_BY_ID = Object.fromEntries(COUNTRIES.map((c) => [c.id, c]));

/** 注册界面用的国籍列表（按权重排序，热门在前） */
export const COUNTRY_OPTIONS = COUNTRIES.slice().sort((a, b) => b.weight - a.weight);

/** 某国家的地区列表；未知 id 返回空数组而不是抛错 */
export function regionsOf(countryId) {
  return (COUNTRY_BY_ID[countryId] || {}).regions || [];
}
