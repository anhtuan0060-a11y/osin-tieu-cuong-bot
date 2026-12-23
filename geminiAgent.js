const { GoogleGenAI, Type } = require('@google/genai');
const { GEMINI_API_KEY } = require('./config');
const { buildSystemPrompt } = require('./systemPrompt');
const historyStore = require('./historyStore');
const memoryStore = require('./memoryStore');
const webTools = require('./webSearch');
const babyApp = require('./babyAppStore');
const productImages = require('./productImages');

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
const PRIMARY_MODEL = 'gemini-flash-lite-latest';
const FALLBACK_MODEL = 'gemini-flash-latest';
// Chuỗi mô hình thử lần lượt khi Google quá tải (503) hoặc hết hạn mức (429): mỗi mô hình có hạn mức riêng
const MODEL_CHAIN = [PRIMARY_MODEL, 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', FALLBACK_MODEL];
// Thời gian chờ tối đa cho mỗi lần gọi Gemini, quá thời gian thì bỏ và chuyển hướng khác
const REQUEST_TIMEOUT_MS = 30000;

// Khai báo bộ công cụ (Tools) cho Gemini Function Calling
const agentToolDeclarations = [
  {
    name: 'getLiveExchangeRate',
    description: 'Tra cứu tỷ giá ngoại tệ trực tiếp từ ngân hàng theo thời gian thực (USD, EUR, JPY, GBP, CNY...) sang VNĐ. Bắt buộc gọi tool này khi người dùng hỏi tỷ giá, đổi tiền hoặc quy đổi ngoại tệ.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        currencyCode: {
          type: Type.STRING,
          description: 'Mã tiền tệ gốc cần quy đổi sang VNĐ, ví dụ: USD, EUR, JPY, GBP, CNY, SGD, AUD, KRW'
        }
      },
      required: ['currencyCode']
    }
  },
  {
    name: 'searchInternet',
    description: 'Tìm kiếm thời gian thực trên Internet/Google: Bảng giá thị trường, link mua hàng chính hãng (Shopee, Con Cưng, KidsPlaza...), kiểm tra mã sản phẩm từ hình ảnh hoặc tên gọi (bình đun nước, máy tiệt trùng, xe đẩy, bỉm sữa...), bảng thành phần dinh dưỡng (Nutrition Facts), tin tức đời sống. Câu hỏi sức khỏe, y khoa thì dùng searchMedicalSources. BẮT BUỘC gọi tool này khi: (1) người dùng hỏi giá, hỏi mua ở đâu, xin link mua hàng; (2) người dùng hỏi có nên mua hay không, có bị đắt/phí hay không; (3) người dùng gửi ảnh sản phẩm cần kiểm tra giá hoặc tính năng; (4) so sánh sản phẩm hoặc cần số liệu thực tế ngoài đời.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'Từ khóa tìm kiếm tối ưu trên Google (ví dụ: "giá bình đun nước Fatz Baby FB3830BN Shopee", "bảng thành phần sữa Aptamil Cesarbiotik 1", "link mua bình sữa Hegen chính hãng")'
        }
      },
      required: ['query']
    }
  },
  {
    name: 'sendProductImages',
    description: 'Tìm ảnh THẬT của một sản phẩm trên mạng và gửi thẳng vào cuộc trò chuyện Telegram. BẮT BUỘC gọi khi người dùng xin hình, xin ảnh, muốn xem sản phẩm trông thế nào. Không được tả bao bì bằng lời thay cho ảnh.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        productName: {
          type: Type.STRING,
          description: 'Tên MỘT sản phẩm cụ thể, đủ hãng, tên, hàm lượng hoặc mã nếu biết. Người dùng không nêu tên thì lấy sản phẩm đang nói trong hội thoại.'
        }
      },
      required: ['productName']
    }
  },
  {
    name: 'searchMedicalSources',
    description: 'Tra cứu tài liệu y khoa CHUẨN từ nguồn uy tín (WHO, Viện Hàn lâm Nhi khoa Hoa Kỳ AAP, CDC, NHS Anh, Mayo Clinic, Bộ Y tế, BV Nhi Đồng 1, Nhi Đồng 2, Nhi Trung ương, Vinmec, Tâm Anh, VNVC...). Tool tự đọc nội dung thật của 3 bài viết phù hợp nhất và trả về đoạn trích kèm link. BẮT BUỘC gọi tool này (thay vì searchInternet) cho MỌI câu hỏi về sức khỏe, triệu chứng, bệnh, thuốc và liều thuốc, vắc-xin và lịch tiêm, dinh dưỡng theo tuổi, ăn dặm, giấc ngủ, mốc phát triển, sơ cứu.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'Câu tìm kiếm tiếng Việt ngắn gọn, đúng thuật ngữ y khoa (ví dụ: "trẻ 5 tháng sốt khi nào cần đi khám", "liều paracetamol cho trẻ theo cân nặng")'
        },
        englishQuery: {
          type: Type.STRING,
          description: 'Cùng nội dung bằng tiếng Anh để tra nguồn quốc tế (ví dụ: "fever in 5 month old baby when to see doctor", "paracetamol dose children by weight")'
        }
      },
      required: ['query', 'englishQuery']
    }
  },
  {
    name: 'fetchWebPage',
    description: 'Đọc NỘI DUNG THẬT của một trang web (bài viết, tài liệu, trang sản phẩm có giá) từ một đường link cụ thể. Bắt buộc gọi khi người dùng gửi một đường link, khi cần đọc kỹ một kết quả tìm kiếm trước khi trích dẫn, hoặc khi muốn xem chi tiết giá từ link tìm được.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        url: {
          type: Type.STRING,
          description: 'Đường link web cần đọc'
        },
        focus: {
          type: Type.STRING,
          description: 'Câu hỏi hoặc từ khóa cần tìm trong trang, để lấy đúng đoạn liên quan trong bài dài'
        }
      },
      required: ['url']
    }
  },
  {
    name: 'searchFamilyNotebook',
    description: 'Tra cứu sổ tay kiến thức vĩnh viễn của gia đình Sếp Mỡ (hồ sơ sức khỏe, cữ bú, thói quen riêng, lịch sinh hoạt...). Bắt buộc gọi khi muốn kiểm tra kỹ các thông tin gia đình đã dặn dò.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'Từ khóa hoặc chủ đề cần tra cứu trong sổ tay'
        }
      },
      required: ['query']
    }
  },
  {
    name: 'saveToNotebook',
    description: 'Lưu vĩnh viễn một kiến thức, dặn dò, thói quen riêng, hoặc mốc thông tin mới của gia đình Sếp Mỡ vào Sổ tay vĩnh viễn (memory.json). BẮT BUỘC gọi tool này khi: (1) Ba Mẹ dặn dò điều gì cần ghi nhớ; (2) Ba Mẹ dạy kiến thức mới; (3) Ba Mẹ yêu cầu sửa/cập nhật thông tin; (4) Ba Mẹ bảo "nhớ nhé", "ghi nhớ", "học đi", "từ giờ nhớ là...".',
    parameters: {
      type: Type.OBJECT,
      properties: {
        content: {
          type: Type.STRING,
          description: 'Nội dung kiến thức, thói quen hoặc thông tin cần lưu vĩnh viễn'
        },
        topic: {
          type: Type.STRING,
          description: 'Chủ đề của kiến thức (ví dụ: "Dinh dưỡng & Sữa", "Giấc ngủ & Sinh hoạt", "Thói quen riêng", "Sức khỏe & Y tế", "Hồ sơ gia đình", "Kiến thức Sếp dạy")'
        }
      },
      required: ['content']
    }
  },
  {
    name: 'getBabyData',
    description: 'Đọc DỮ LIỆU THẬT mà Ba Mẹ đã ghi trong app chăm sóc bé Mỡ: các cữ bú (giờ, ml, loại sữa), giấc ngủ, thay tã, cân nặng/chiều cao theo thời gian, các mũi đã tiêm và chưa tiêm, nhiệt độ/thuốc/vitamin, kèm tuổi chính xác của bé. BẮT BUỘC gọi khi hỏi về chuyện đã xảy ra với bé (hôm nay bú bao nhiêu, cữ cuối lúc mấy giờ, ngủ được bao lâu, mấy ngày chưa ị, cân nặng mới nhất, tăng cân có đều không, mũi nào sắp tới), và khi cần lượng sữa, cân nặng, tuổi thật của bé để tư vấn. Số liệu từ tool này ưu tiên hơn sổ tay. Không được bịa số nếu tool không trả về.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        topic: {
          type: Type.STRING,
          description: 'Mục cần xem: feeding (bú), sleep (ngủ), diaper (tã), growth (cân nặng, chiều cao), vaccine (tiêm chủng), health (nhiệt độ, thuốc), all (tất cả)'
        },
        days: {
          type: Type.NUMBER,
          description: 'Số ngày gần nhất cần xem, tính cả hôm nay (1 = chỉ hôm nay, 2 = hôm nay và hôm qua, 7 = một tuần). Mặc định 3.'
        }
      },
      required: ['topic']
    }
  },
  {
    name: 'getTelegramGroupInfo',
    description: 'Tra cứu thông tin kỹ thuật và quản trị về nhóm Telegram (tên nhóm, số lượng thành viên, chat ID, loại nhóm, người gửi, hoặc danh sách các nhóm bot đang tham gia). BẮT BUỘC gọi tool này khi người dùng hỏi về nhóm, số lượng thành viên, kiểm tra xem bot đang ở những nhóm nào, hoặc hỏi về một nhóm cụ thể như "group bé mỡ".',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'Tên nhóm hoặc từ khóa nhóm cần tra cứu (ví dụ: "bé mỡ", "gia đình"), hoặc để trống nếu muốn lấy thông tin nhóm hiện tại / tất cả các nhóm.'
        }
      },
      required: []
    }
  }
];

// Nhìn từng ảnh để loại ảnh sai sản phẩm (logo, banner, hãng khác). Lỗi mọi mô hình thì ném lỗi, không gửi ảnh chưa kiểm
async function verifyProductImages(productName, candidates) {
  const parts = [{
    text: `Sản phẩm cần tìm: "${productName}". Dưới đây là ${candidates.length} ảnh, đánh số từ 0. Với mỗi ảnh, cho biết match = true CHỈ KHI ảnh chụp rõ đúng sản phẩm đó (đúng hãng nếu tên có nêu hãng, đúng loại); logo, banner, ảnh người, nguyên liệu, sản phẩm khác thì false. label = tên hãng và tên sản phẩm đọc được trên bao bì, không đoán thêm.`
  }];
  candidates.forEach((c, i) => {
    parts.push({ text: `Ảnh ${i}:` }, { inlineData: { data: c.buffer.toString('base64'), mimeType: c.mimeType } });
  });
  let lastErr;
  for (const model of MODEL_CHAIN) {
    try {
      const res = await ai.models.generateContent({
        model,
        contents: [{ role: 'user', parts }],
        config: {
          abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: { index: { type: Type.INTEGER }, match: { type: Type.BOOLEAN }, label: { type: Type.STRING } },
              required: ['index', 'match', 'label']
            }
          }
        }
      });
      const seen = new Set();
      return JSON.parse(res.text)
        .filter(v => v.match && candidates[v.index] && !seen.has(v.index) && seen.add(v.index))
        .map(v => ({ ...candidates[v.index], label: v.label || candidates[v.index].title }));
    } catch (err) {
      lastErr = err;
      console.warn(`⚠️ [Kiểm ảnh] ${model} lỗi: ${String(err.message || '').slice(0, 100)}`);
    }
  }
  throw lastErr;
}

// Hàm thực thi các Tools
async function executeToolCall(toolName, args, telegramContext = null) {
  console.log(`🛠️ [Agent ToolCall] Thực thi: ${toolName}(${JSON.stringify(args)})`);
  try {
    switch (toolName) {
      case 'getLiveExchangeRate': {
        const info = await webTools.getLiveExchangeRate(args.currencyCode || 'USD');
        if (info) {
          return {
            status: 'success',
            baseCurrency: info.base,
            targetCurrency: 'VND',
            exchangeRate: info.rateVND,
            formattedRate: info.formattedRate,
            updateTime: info.updateTime,
            instruction: `Tỷ giá hiện tại là 1 ${info.base} = ${info.formattedRate} VNĐ. Bạn PHẢI dùng đúng tỷ giá này để làm phép tính nhân cho người dùng.`
          };
        }
        return { status: 'failed', message: 'Không lấy được tỷ giá thời gian thực từ ngân hàng.' };
      }

      case 'searchInternet': {
        const results = await webTools.searchWeb(args.query);
        if (results && results.length > 0) {
          return {
            status: 'success',
            count: results.length,
            results: results.map(r => ({
              title: r.title,
              snippet: r.snippet,
              url: r.url
            }))
          };
        }
        return {
          status: 'empty',
          message: 'Không tìm thấy kết quả nào (công cụ tìm kiếm có thể đang tạm bị chặn). KHÔNG gọi lại searchInternet thêm nữa trong lượt này.',
          instruction: 'Trả lời bằng kiến thức chung nhưng KHÔNG được đưa con số cụ thể (giá tiền, thời lượng pin, thông số kỹ thuật) như thể đã kiểm chứng. Nếu buộc phải nêu thì ghi rõ "ước lượng, chưa kiểm chứng được lúc này" và gợi ý người dùng hỏi lại sau ít phút để em tra giá/thông số thật.'
        };
      }

      case 'sendProductImages': {
        const noImage = 'Nói thật là chưa tìm được ảnh đúng sản phẩm. KHÔNG tả bao bì bằng lời, KHÔNG nói là đã gửi hình.';
        if (!telegramContext) return { status: 'failed', message: noImage };
        const candidates = await productImages.findProductImages(args.productName);
        const matched = candidates.length ? (await verifyProductImages(args.productName, candidates)).slice(0, 2) : [];
        console.log(`🖼️ [Kiểm ảnh] ${matched.length}/${candidates.length} ảnh đúng "${args.productName}".`);
        if (matched.length === 0) return { status: 'empty', message: noImage };
        telegramContext.outgoingImages = [...(telegramContext.outgoingImages || []), ...matched].slice(0, 4);
        return {
          status: 'success',
          images: matched.map(m => ({ label: m.label, pageTitle: m.title, url: m.pageUrl })),
          instruction: 'Hệ thống TỰ gửi các ảnh này ngay sau câu trả lời của bạn. Trả lời ngắn: tên sản phẩm theo label, link trang nguồn. KHÔNG tả bao bì, KHÔNG khẳng định hàng chính hãng nếu chưa kiểm chứng. Nếu là thuốc hoặc thực phẩm bổ sung cho mẹ hay bé: nhắc hỏi bác sĩ hoặc dược sĩ trước khi dùng.'
        };
      }

      case 'searchMedicalSources': {
        const { readSources, otherResults } = await webTools.searchTrustedSources(args.query || '', args.englishQuery || '');
        console.log(`📚 [Medical Sources] Đã đọc ${readSources.length} tài liệu: ${readSources.map(s => s.sourceName).join(', ') || 'không có'}; gợi ý thêm ${otherResults.length}.`);
        if (readSources.length === 0 && otherResults.length === 0) {
          return {
            status: 'empty',
            instruction: 'Không tìm thấy tài liệu từ nguồn y khoa uy tín. Phải nói thật với Ba Mẹ là chưa tra được nguồn chuẩn, chỉ đưa lời khuyên an toàn chung đã được công nhận rộng rãi và khuyên hỏi bác sĩ nhi. CẤM bịa số liệu, CẤM bịa tên tổ chức hay nghiên cứu.'
          };
        }
        return {
          status: 'success',
          readSources,
          otherResults,
          instruction: 'Chỉ trả lời dựa trên nội dung trong readSources (đã đọc thật). Cuối câu trả lời ghi mục "📚 Nguồn:" liệt kê dạng [Tên tổ chức](url) đúng những nguồn đã dùng. Nếu các nguồn nói khác nhau, nêu rõ sự khác biệt. Chi tiết nào không có trong nguồn thì nói rõ là không có, không tự thêm. otherResults chỉ là gợi ý chưa đọc, muốn trích dẫn thì gọi fetchWebPage đọc trước.'
        };
      }

      case 'fetchWebPage': {
        const pageData = await webTools.fetchUrlContent(args.url, args.focus || '', 4000);
        if (pageData && !pageData.error) {
          return {
            status: 'success',
            title: pageData.title,
            listedPrice: pageData.price,
            description: pageData.description,
            content: pageData.content,
            trustedSource: webTools.getTrustedSourceName(pageData.url) || 'Không nằm trong danh sách nguồn y khoa uy tín',
            url: pageData.url
          };
        }
        return { status: 'failed', error: pageData?.error || 'Không tải được trang web.' };
      }

      case 'searchFamilyNotebook': {
        const memories = memoryStore.loadMemories();
        const q = (args.query || '').toLowerCase().trim();
        const matched = q
          ? memories.filter(m => m.topic.toLowerCase().includes(q) || m.content.toLowerCase().includes(q))
          : memories;
        return {
          status: 'success',
          foundCount: matched.length > 0 ? matched.length : memories.length,
          memories: matched.length > 0 ? matched : memories
        };
      }

      case 'getBabyData': {
        if (!babyApp.isEnabled()) {
          return { status: 'failed', message: 'Chưa nối app chăm sóc bé (thiếu BABY_APP_SHEET_URL). Dùng sổ tay gia đình thay thế và nói rõ số liệu có thể chưa mới.' };
        }
        try {
          const report = await babyApp.getBabyReport({ topic: args.topic, days: args.days });
          return { status: 'success', report, instruction: 'Trả lời dựa trên đúng số liệu này. Luôn nêu giờ tải số liệu (dòng "Số liệu app tải lúc…") trong câu trả lời. Nếu có ⚠️ số liệu CŨ thì nói rõ là chưa lấy được dữ liệu mới nhất. Ngày nào không có ghi chép thì nói là app chưa ghi, không suy diễn là bé không bú/không ngủ. Không được khẳng định "chưa ghi nhận" dựa trên trí nhớ cuộc trò chuyện cũ.' };
        } catch (err) {
          return { status: 'failed', message: `Không đọc được app chăm sóc bé: ${err.message}. Nói rõ cho Ba Mẹ biết, không được tự đoán số liệu.` };
        }
      }

      case 'saveToNotebook': {
        const content = (args.content || '').trim();
        if (!content) {
          return { status: 'failed', message: 'Nội dung ghi nhớ không được để trống.' };
        }
        const topic = args.topic || 'Kiến thức Sếp dạy';
        const added = memoryStore.addMemory(content, topic);
        resetAllChatSessions();
        console.log(`🧠 [Agent Tool: saveToNotebook] Đã tự động lưu mục #${added.id} [${added.topic}]: "${added.content}"`);
        return {
          status: 'success',
          id: added.id,
          topic: added.topic,
          content: added.content,
          message: `Đã ghi nhớ vĩnh viễn vào sổ tay mục #${added.id} [${added.topic}]. Toàn bộ các phiên chat nhóm và riêng sẽ lập tức áp dụng kiến thức này.`
        };
      }

      case 'getTelegramGroupInfo': {
        if (!telegramContext) {
          return { status: 'failed', message: 'Không có ngữ cảnh Telegram.' };
        }

        const knownGroups = telegramContext.knownGroups || [];
        const botApi = telegramContext.botApi;
        const q = (args?.query || '').trim().toLowerCase();

        // 1. Nếu đang ở trong một nhóm cụ thể và không tìm kiếm nhóm khác
        if (telegramContext.isGroup && (!q || (telegramContext.chatTitle || '').toLowerCase().includes(q))) {
          let liveCount = telegramContext.memberCount;
          if (telegramContext.ctx && typeof telegramContext.ctx.getChatMemberCount === 'function') {
            try {
              liveCount = await telegramContext.ctx.getChatMemberCount();
            } catch (e) {
              console.warn('⚠️ Lỗi getChatMemberCount:', e.message);
            }
          }
          return {
            status: 'success',
            isGroup: true,
            chatType: telegramContext.chatType || 'supergroup',
            chatTitle: telegramContext.chatTitle || 'Nhóm hiện tại',
            chatId: telegramContext.chatId,
            memberCount: liveCount || 'Không rõ',
            sender: telegramContext.sender || 'Không rõ',
            instruction: `Nhóm "${telegramContext.chatTitle}" hiện đang có ${liveCount} thành viên. Hãy trả lời trực tiếp, rõ ràng con số này cho Ba Mỡ, tuyệt đối không thoái thác.`
          };
        }

        // 2. Tìm kiếm nhóm theo query hoặc lấy các nhóm đã biết trong danh bạ
        if (knownGroups.length > 0) {
          let matched = q
            ? knownGroups.filter(g => g.title && g.title.toLowerCase().includes(q))
            : knownGroups;

          if (matched.length === 0) {
            matched = knownGroups;
          }

          const refreshedGroups = await Promise.all(matched.map(async (g) => {
            let count = g.memberCount;
            if (botApi && typeof botApi.getChatMemberCount === 'function') {
              try {
                count = await botApi.getChatMemberCount(g.id);
              } catch (e) {}
            }
            return {
              id: g.id,
              title: g.title,
              type: g.type,
              memberCount: count || g.memberCount || 'Không rõ'
            };
          }));

          return {
            status: 'success',
            isGroup: telegramContext.isGroup,
            currentChat: telegramContext.chatTitle,
            matchedCount: refreshedGroups.length,
            groups: refreshedGroups,
            instruction: `Tiểu Cường đang là thành viên túc trực trong các nhóm Telegram sau: ${refreshedGroups.map(g => `"${g.title}" (${g.memberCount} thành viên)`).join(', ')}. Hãy báo cáo rõ ràng, thân mật cho Ba Mỡ biết.`
          };
        }

        // 3. Nếu danh bạ tạm thời chưa lưu nhóm nào (chưa có tin nhắn trong nhóm kể từ lúc bot khởi động)
        return {
          status: 'empty_registry',
          isGroup: false,
          instruction: 'Hiện tại danh bạ của Tiểu Cường chưa lưu được ID nhóm nào (có thể do vừa khởi động lại trên Render hoặc chưa có tin nhắn nào trong nhóm). Hãy thưa với Ba Mỡ rằng Tiểu Cường luôn sẵn sàng túc trực phục vụ; nếu Ba Mỡ đã thêm em vào nhóm rồi, Ba Mỡ chỉ cần vào nhóm nhắn một tin bất kỳ hoặc tag @bot để em lập tức đồng bộ danh bạ nhóm nhé.'
        };
      }

      default:
        return { status: 'unknown_tool', message: `Công cụ ${toolName} không tồn tại.` };
    }
  } catch (err) {
    console.error(`❌ Lỗi thực thi tool ${toolName}:`, err.message);
    return { status: 'error', error: err.message };
  }
}

// Quản lý các phiên Chat đa lượt (Multi-turn Sessions)
const activeSessions = new Map();

// Đăng ký listener: Khi historyStore hoàn thành nén ngữ cảnh ngầm, tự động reset session RAM
historyStore.setOnCompressionComplete((sessionKey) => {
  console.log(`🔄 [Context Sync] Session ${sessionKey} đã hoàn thành nén ngữ cảnh cũ, làm mới phiên RAM...`);
  resetChatSession(sessionKey);
});

function getOrCreateChatSession(sessionKey, displayName, forceReset = false) {
  if (!forceReset && activeSessions.has(sessionKey)) {
    const existingChat = activeSessions.get(sessionKey);
    try {
      const liveHistory = existingChat.getHistory();
      if (Array.isArray(liveHistory) && liveHistory.length > 42) {
        console.log(`🔄 [Context Sync] Phiên RAM ${sessionKey} vượt ngưỡng 20 lượt chat (${liveHistory.length} tin nhắn), đồng bộ làm mới từ lịch sử nén...`);
        activeSessions.delete(sessionKey);
      }
    } catch (e) {
      // Bỏ qua nếu không đọc được liveHistory
    }
  }

  if (forceReset || !activeSessions.has(sessionKey)) {
    const fullSystemPrompt = buildSystemPrompt(displayName);
    const history = forceReset ? [] : historyStore.getSessionHistoryForGemini(sessionKey);

    const chat = ai.chats.create({
      model: PRIMARY_MODEL,
      history: history.length > 0 ? history : undefined,
      config: {
        systemInstruction: fullSystemPrompt,
        temperature: 0.7,
        tools: [{ functionDeclarations: agentToolDeclarations }]
      }
    });

    activeSessions.set(sessionKey, chat);
  }
  return activeSessions.get(sessionKey);
}

// Hàm gửi tin nhắn có cơ chế tự động thử lại khi gặp 429 (Rate Limit), 503 (Server Quá Tải) hoặc Socket Timeout
async function sendChatMessageWithRetry(targetChat, messagePayload, maxRetries = 3, extraConfig = {}) {
  let attempt = 0;
  while (attempt <= maxRetries) {
    try {
      // Truyền lại toàn bộ cấu hình phiên (system prompt, tools) kèm tín hiệu hủy khi quá thời gian
      return await targetChat.sendMessage({
        message: messagePayload,
        config: { ...targetChat.config, ...extraConfig, abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
      });
    } catch (err) {
      attempt++;
      const isTemporary = /429|503|RESOURCE_EXHAUSTED|UNAVAILABLE|high demand|fetch failed|abort|timeout/i.test(err.message || '');
      if (isTemporary && attempt <= maxRetries) {
        const matchSec = (err.message || '').match(/retry in ([\d\.]+)s/i);
        let waitMs = matchSec ? Math.ceil(parseFloat(matchSec[1]) + 2) * 1000 : attempt * 6000;
        waitMs = Math.min(waitMs, 45000);
        const reason = (err.message || '').match(/429|503|RESOURCE_EXHAUSTED|UNAVAILABLE|high demand|fetch failed|abort|timeout/i);
        console.warn(`⏳ [Gemini API Retry] Lỗi tạm thời (${reason ? reason[0] : 'không rõ'}), đang đợi ${(waitMs / 1000).toFixed(0)}s thử lại lần ${attempt}/${maxRetries}...`);
        await new Promise(r => setTimeout(r, waitMs));
      } else {
        throw err;
      }
    }
  }
}

// Vòng lặp Agentic AI xử lý Tool Calls tự động đến khi có câu trả lời cuối cùng
async function askGeminiAgent(sessionKey, displayName, userPrompt, imageBase64 = null, telegramContext = null) {
  const chat = getOrCreateChatSession(sessionKey, displayName);

  // Chỉ xét lời người dùng thật sự nói (bỏ thẻ không gian, tên người gửi, đoạn trích dẫn) khi quyết định
  // mở sổ tay / ép tra nguồn y khoa. Tên "Mẹ Mỡ (Yến Oanh)" trong thẻ người gửi từng làm sổ tay luôn bị mở.
  const senderMatch = userPrompt.match(/\[Người gửi:[^\]]*\]:\s*([\s\S]*)$/);
  const spokenText = (senderMatch ? senderMatch[1] : userPrompt).trim();
  // Câu trống không (ngắn, không nêu chủ đề): ghép thêm câu hỏi liền trước để hiểu đang nói về chuyện gì
  const isAcknowledgement = /^(ok|oke|okay|cảm ơn|cám ơn|thanks|thank|tks|ừ|ừm|uh|vâng|dạ|được rồi|hay quá|tốt quá|good)(?=[\s.,!?]|$)/i.test(spokenText);
  const isElliptical = spokenText.split(/\s+/).length <= 8 && !isAcknowledgement;
  const previousQuestion = isElliptical ? historyStore.getLastUserQuestion(sessionKey) : null;
  const gateText = previousQuestion ? `${previousQuestion}\n${spokenText}` : spokenText;
  if (previousQuestion) console.log(`🧵 [Context Thread] Câu ngắn "${spokenText}" được hiểu nối tiếp câu trước: "${previousQuestion.slice(0, 80)}"`);

  // Áp dụng Intent-Gated Dynamic Memory: Chỉ nạp sổ tay nếu câu hỏi thực sự liên quan đến bé Mỡ
  const relevantMemory = memoryStore.getRelevantMemories(gateText);
  const effectivePrompt = relevantMemory
    ? `${relevantMemory}\n${userPrompt}`
    : userPrompt;

  // Tạo nội dung tin nhắn ban đầu (hỗ trợ text hoặc multimodal có ảnh)
  let initialMessage;
  if (imageBase64) {
    initialMessage = [
      { text: effectivePrompt },
      {
        inlineData: {
          data: imageBase64,
          mimeType: 'image/jpeg'
        }
      }
    ];
  } else {
    initialMessage = effectivePrompt;
  }

  // Thử lần lượt từng mô hình trong MODEL_CHAIN, luôn bắt đầu lại từ mô hình chính.
  // Khi chuyển mô hình thì mang theo nguyên lịch sử hội thoại để bot không bị "mất trí nhớ".
  // Câu hỏi sức khỏe (không kèm ảnh): ép lượt đầu BẮT BUỘC gọi searchMedicalSources để có tài liệu chuẩn, chống "chém gió"
  // Câu hỏi chỉ về số liệu của bé (bú, ngủ, tã...) KHÔNG ép tra y khoa: chỉ cần đọc app.
  // Nhưng nếu hỏi chuẩn/khuyến nghị/bình thường/có sao... thì vẫn phải tra nguồn đúng.
  const BABY_GUIDELINE_ASK = /(chuẩn|khuyến nghị|khuyen nghi|bình thường|đủ|nên|có sao|bao nhiêu là|có bị|an toàn|sốt|bệnh|triệu chứng|nguy hiểm)/i;
  const isBabyDataOnly = babyApp.isBabyDataQuestion(gateText) && !BABY_GUIDELINE_ASK.test(gateText);
  const forceMedicalLookup = !imageBase64 && !isAcknowledgement && !isBabyDataOnly && webTools.isMedicalQuestion(gateText);
  // Câu hỏi về số liệu đã ghi của bé: ép tra app chăm sóc bé (có thể kèm tra y khoa nếu cũng là câu sức khỏe)
  const forceBabyData = !imageBase64 && !isAcknowledgement && babyApp.isBabyDataQuestion(gateText);
  // Xin xem hình sản phẩm: ép tìm và gửi ảnh thật, không để bot tả bao bì bằng lời
  const forceImages = !imageBase64 && !!telegramContext && productImages.isImageRequest(spokenText);
  const forcedTools = forceImages ? ['sendProductImages'] : [...(forceBabyData ? ['getBabyData'] : []), ...(forceMedicalLookup ? ['searchMedicalSources'] : [])];
  const firstTurnConfig = forcedTools.length
    ? { toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: forcedTools } } }
    : {};
  if (forceMedicalLookup) console.log('🩺 [Medical Gate] Câu hỏi sức khỏe: bắt buộc tra nguồn y khoa uy tín trước khi trả lời.');
  if (forceImages) console.log('🖼️ [Image Gate] Người dùng xin hình: bắt buộc tìm ảnh thật.');
  if (forceBabyData) console.log('👶 [Baby Data Gate] Câu hỏi về số liệu của bé: bắt buộc đọc app chăm sóc bé.');

  let currentResponse;
  for (let i = 0; i < MODEL_CHAIN.length; i++) {
    const modelName = MODEL_CHAIN[i];
    const isLast = i === MODEL_CHAIN.length - 1;
    const prevChat = activeSessions.get(sessionKey) || chat;
    const targetChat = prevChat.model === modelName
      ? prevChat
      : ai.chats.create({ model: modelName, history: prevChat.getHistory(true), config: prevChat.config });
    try {
      // Mô hình chưa phải cuối chuỗi: lỗi là chuyển ngay, không chờ thử lại
      currentResponse = await sendChatMessageWithRetry(targetChat, initialMessage, isLast ? 2 : 0, firstTurnConfig);
      activeSessions.set(sessionKey, targetChat);
      if (i > 0) console.log(`🔀 [Model Chain] Đã trả lời bằng mô hình dự phòng: ${modelName}`);
      break;
    } catch (err) {
      console.warn(`⚠️ [Model Chain] Mô hình ${modelName} lỗi: ${String(err.message || '').slice(0, 150)}`);
      if (isLast) throw err;
    }
  }

  // Vòng lặp giải quyết Tool Calls (tối đa 5 vòng để tránh lặp vô tận)
  let loopCount = 0;
  const consultedSources = [];
  // Đếm số lần tra cứu web thành công / thất bại trong lượt này
  const webLookup = { ok: 0, failed: 0 };
  // Link hợp lệ = link người dùng gửi + link công cụ trả về
  const knownUrls = new Set(webTools.extractUrls(userPrompt));
  let activeChat = activeSessions.get(sessionKey);

  // Gửi kết quả công cụ: mô hình hiện tại quá tải thì chuyển sang mô hình khác trong chuỗi, mang theo nguyên lịch sử
  // (kể cả tài liệu vừa tra), để không mất công tra cứu chỉ vì Google nghẽn đúng lúc tổng hợp câu trả lời
  async function sendToolResultsWithFallback(payload) {
    try {
      return await sendChatMessageWithRetry(activeChat, payload, 1);
    } catch (err) {
      let lastErr = err;
      for (const modelName of MODEL_CHAIN.filter(m => m !== activeChat.model)) {
        console.warn(`🔀 [Model Chain] Bước tổng hợp lỗi (${String(lastErr.message || '').slice(0, 60)}), chuyển sang ${modelName}...`);
        const nextChat = ai.chats.create({ model: modelName, history: activeChat.getHistory(true), config: activeChat.config });
        try {
          const res = await sendChatMessageWithRetry(nextChat, payload, 0);
          activeChat = nextChat;
          activeSessions.set(sessionKey, nextChat);
          return res;
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr;
    }
  }

  while (currentResponse.functionCalls && currentResponse.functionCalls.length > 0 && loopCount < 5) {
    loopCount++;
    console.log(`🔄 [Agent Loop Turn ${loopCount}] Nhận ${currentResponse.functionCalls.length} yêu cầu gọi Tool từ Gemini...`);

    const functionResponses = await Promise.all(
      currentResponse.functionCalls.map(async (call) => {
        // Công cụ tìm kiếm đã bị chặn ở lượt này thì không tìm lại nữa (tránh lặp 4-5 vòng mất 20 giây)
        const isSearchTool = call.name === 'searchInternet' || call.name === 'searchMedicalSources';
        const result = (isSearchTool && webLookup.failed > 0 && webLookup.ok === 0)
          ? { status: 'empty', message: 'Công cụ tìm kiếm đang tạm bị chặn, KHÔNG tìm lại nữa. Hãy trả lời ngay và nói rõ chưa kiểm chứng được số liệu.' }
          : await executeToolCall(call.name, call.args, telegramContext);
        if (['searchInternet', 'searchMedicalSources', 'fetchWebPage'].includes(call.name)) {
          if (result && result.status === 'success') webLookup.ok++;
          else if (isSearchTool) webLookup.failed++;
        }
        // Ghi lại mọi đường link thật mà công cụ trả về (để chặn link bịa trong câu trả lời)
        (JSON.stringify(result || {}).match(/https?:\/\/[^\s"\\<>]+/g) || []).forEach(u => knownUrls.add(u));
        // Ghi lại các tài liệu y khoa đã đọc thật để gắn nguồn cuối câu trả lời
        if (call.name === 'searchMedicalSources' && Array.isArray(result.readSources)) {
          result.readSources.forEach(s => consultedSources.push(s));
        }
        return {
          functionResponse: {
            name: call.name,
            response: result
          }
        };
      })
    );

    currentResponse = await sendToolResultsWithFallback(functionResponses);
  }

  // Nếu sau các vòng lặp mà Gemini vẫn trả về functionCall (chưa chốt text câu trả lời):
  if (!currentResponse.text && currentResponse.functionCalls && currentResponse.functionCalls.length > 0) {
    console.log('⚡ Model vẫn muốn gọi thêm tool, gửi phản hồi chốt câu trả lời cuối cùng cho người dùng...');
    const dummyResponses = currentResponse.functionCalls.map(c => ({
      functionResponse: {
        name: c.name,
        response: { status: 'complete', message: 'Dữ liệu đã đủ. Hãy tổng hợp câu trả lời chi tiết, chính xác và đầy đủ nhất cho Ba Mỡ ngay.' }
      }
    }));
    try {
      currentResponse = await sendChatMessageWithRetry(activeChat, dummyResponses);
    } catch (e) {
      console.warn('⚠️ Lỗi chốt câu trả lời:', e.message);
    }
  }

  // Trích xuất text từ response (hỗ trợ cả getter .text và candidates parts)
  let finalText = currentResponse.text;
  if (!finalText && currentResponse.candidates?.[0]?.content?.parts) {
    finalText = currentResponse.candidates[0].content.parts
      .filter(p => p.text)
      .map(p => p.text)
      .join('\n')
      .trim();
  }

  // Cứu cánh khẩn cấp: Nếu vòng lặp tool vẫn chưa trả về text, gọi thẳng generateContent để tổng hợp câu trả lời
  if (!finalText) {
    try {
      console.log('⚡ Kích hoạt cứu cánh GenerateContent trực tiếp để trả lời cho Sếp...');
      const emergencyRes = await ai.models.generateContent({
        model: PRIMARY_MODEL,
        contents: `Người dùng hỏi: "${effectivePrompt}". Hãy tổng hợp câu trả lời chi tiết, chính xác, lịch sự và chu đáo nhất cho Sếp ngay.`
      });
      finalText = emergencyRes.text?.trim();
    } catch (e) {
      console.warn('⚠️ Cứu cánh thất bại:', e.message);
    }
  }

  // Bot quên ghi nguồn, hoặc ghi nguồn mơ hồ không có link: bỏ dòng nguồn mơ hồ và gắn danh sách tài liệu đã đọc thật
  // Chặn link bịa: link Markdown không xuất phát từ người dùng hay từ công cụ thì gỡ link, chỉ giữ chữ
  if (finalText) {
    finalText = finalText.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (match, label, url) => {
      if (knownUrls.has(url)) return match;
      console.warn(`🚫 [Link Guard] Gỡ link không có trong kết quả tra cứu: ${url}`);
      return label;
    });
  }

  // Dòng nhãn nguồn: bắt đầu bằng (📚, *, •, -) rồi "Nguồn" / "Tài liệu tham khảo"
  const SOURCE_LABEL = /^[\s>*_•\-📚]*(Nguồn|Tài liệu tham khảo)/i;
  const hasLinkedSources = finalText && /^[\s>*_•\-📚]*(Nguồn|Tài liệu tham khảo)[\s\S]*https?:\/\//im.test(finalText.slice(-1500));
  if (finalText && consultedSources.length > 0 && !hasLinkedSources) {
    finalText = finalText
      .split('\n')
      .filter(line => !(SOURCE_LABEL.test(line) && !/https?:\/\//i.test(line)))
      .join('\n')
      .trimEnd();
    const seenUrls = new Set();
    const lines = consultedSources
      .filter(s => !seenUrls.has(s.url) && seenUrls.add(s.url))
      .map(s => `• [${s.sourceName}](${s.url})`);
    finalText += `\n\n📚 Nguồn đã tra cứu:\n${lines.join('\n')}`;
  }

  // Tra cứu thất bại hoàn toàn mà câu trả lời vẫn có con số: gắn cảnh báo để người đọc không tin nhầm là số đã kiểm chứng
  if (finalText && webLookup.failed > 0 && webLookup.ok === 0 && /\d/.test(finalText)) {
    console.warn('⚠️ [Fact Guard] Không tra được nguồn, gắn cảnh báo số liệu chưa kiểm chứng.');
    finalText += '\n\n⚠️ Lúc này em chưa tra được nguồn trên mạng (công cụ tìm kiếm đang tạm nghẽn), nên các con số ở trên chỉ là ước lượng theo hiểu biết chung, chưa kiểm chứng. Mình hỏi lại em sau vài phút để em tra giá và thông số thật nhé!';
  }

  const finalReply = finalText || 'Dạ Ba Mỡ ơi, Tiểu Cường đang tra cứu thông tin này nhưng mạng bên ngoài phản hồi hơi chậm, Ba Mỡ đợi em một chút rồi hỏi lại giúp em nhé! 🙏';
  return finalReply;
}

function resetChatSession(sessionKey) {
  activeSessions.delete(sessionKey);
}

function resetAllChatSessions() {
  const count = activeSessions.size;
  activeSessions.clear();
  console.log(`🧹 [Global Session Reset] Đã làm mới toàn bộ ${count} phiên chat trên RAM (cả nhóm và chat riêng).`);
}

module.exports = {
  ai,
  askGeminiAgent,
  getOrCreateChatSession,
  resetChatSession,
  resetAllChatSessions
};
