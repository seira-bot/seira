export type Locale = "en-US" | "id";
export type View = "01-chat" | "02-organize" | "03-instructions";

interface Conversation {
  title: string;
  turns: [question: string, answer: string][];
}

export interface Example {
  character: string;
  role: string;
  section: string;
  instructions?: string;
  view?: View;
  main: Conversation;
  others?: Conversation[];
}

export function examples(locale: Locale): Example[] {
  const text = (en: string, id: string) => locale === "id" ? id : en;
  const cafe = text("Coffee shop", "Kedai kopi");
  const studio = text("Creative studio", "Studio kreatif");
  return [
    {
      character: "mira", role: text("Event planner", "Perencana acara"), section: cafe, view: "01-chat",
      main: {
        title: text("Saturday tasting", "Cicip kopi hari Sabtu"),
        turns: [
          [
            text("Eight guests, three coffees from Java, 45 minutes. How should we run the tasting?",
              "Ada delapan tamu, tiga kopi dari Jawa, dan waktu 45 menit. Bagaimana alur acaranya?"),
            text(
              "**Saturday coffee tasting**\n\nLabel the coffees A, B and C. Save the names for the end.\n\n| Time | Activity | What to prepare |\n| --- | --- | --- |\n| 09:00 | Welcome the guests | Water and tasting cards |\n| 09:05 | Smell the grounds | Three jars per table |\n| 09:15 | Taste all three coffees | Three small cups per guest |\n| 09:35 | Vote and reveal the names | A map of Java |",
              "**Cicip kopi hari Sabtu**\n\nBeri label A, B, dan C. Rahasiakan nama kopinya sampai akhir.\n\n| Waktu | Kegiatan | Perlengkapan |\n| --- | --- | --- |\n| 09.00 | Sambut tamu | Air putih dan kartu catatan |\n| 09.05 | Kenali aroma kopi | Tiga stoples per meja |\n| 09.15 | Cicipi ketiga kopi | Tiga cangkir kecil per tamu |\n| 09.35 | Pilih favorit dan buka label | Peta Jawa |",
            ),
          ],
          [
            text("What should we put on the cards?", "Apa saja yang perlu ditulis di kartu?"),
            text("Give each coffee a row with three prompts. **What do you smell? What do you taste? What lingers?** Leave room to circle a favorite.",
              "Buat satu baris untuk setiap kopi dengan tiga pertanyaan. **Aromanya seperti apa? Apa rasanya? Rasa apa yang tertinggal?** Sisakan ruang untuk melingkari kopi favorit."),
          ],
        ],
      },
    },
    {
      character: "lumi", role: text("Head barista", "Kepala barista"), section: cafe, view: "02-organize",
      main: {
        title: text("Pour-over recipe", "Resep kopi saring"),
        turns: [
          [
            text("How do I brew two cups with a paper filter?", "Bagaimana cara menyeduh dua cangkir kopi dengan filter kertas?"),
            text(
              "**Pour-over for two**\n\nUse **30 g of coffee** and **480 g of water**. Start with a medium grind.\n\n1. Rinse the filter and empty the carafe.\n2. Add the coffee and pour 60 g of water. Wait 30 seconds.\n3. Pour slowly in circles until the scale reads 300 g.\n4. Finish at 480 g. Swirl the carafe before serving.",
              "**Kopi saring untuk berdua**\n\nSiapkan **30 g kopi** dengan gilingan sedang dan **480 g air**.\n\n1. Bilas filter, lalu buang air bilasannya.\n2. Masukkan kopi dan tuang 60 g air. Tunggu 30 detik.\n3. Tuang air perlahan dengan gerakan memutar sampai timbangan menunjukkan 300 g.\n4. Lanjutkan hingga 480 g. Putar teko perlahan sebelum disajikan.",
            ),
          ],
          [
            text("What if it tastes bitter?", "Kalau rasanya terlalu pahit?"),
            text("Try a slightly coarser grind. Keep the water and coffee amounts the same so you can taste the difference.",
              "Coba giling sedikit lebih kasar. Pertahankan takaran air dan kopi agar perbedaannya mudah dikenali."),
          ],
        ],
      },
      others: [
        {
          title: text("Coffee order", "Pesanan kopi"),
          turns: [[
            text("How much coffee do I need for 20 cups at 15 g each?", "Berapa banyak kopi untuk 20 cangkir jika tiap cangkir perlu 15 g?"),
            text("You need 300 g. Order 330 g to allow for two test cups.", "Siapkan 300 g. Pesan 330 g jika ingin mencoba dua cangkir dulu."),
          ]],
        },
        {
          title: text("Cold brew ratio", "Takaran seduh dingin"),
          turns: [[
            text("How much coffee goes into a liter of cold brew?", "Berapa banyak kopi untuk seduh dingin dengan satu liter air?"),
            text("Start with 100 g of coarse grounds per liter of water.", "Coba gunakan 100 g kopi giling kasar per liter air."),
          ]],
        },
      ],
    },
    {
      character: "felix", role: text("Bookkeeper", "Staf keuangan"), section: cafe,
      main: {
        title: text("Event budget", "Anggaran acara"),
        turns: [[
          text("Split Rp360,000 between eight guests.", "Bagi biaya Rp360.000 untuk delapan tamu."),
          text("Each guest pays Rp45,000.", "Biaya per tamu Rp45.000."),
        ]],
      },
    },
    {
      character: "iris", role: text("Copy editor", "Editor naskah"), section: studio, view: "03-instructions",
      instructions: text("Write like a friendly host. Use short sentences. Offer two options and explain which one suits the reader.",
        "Tulis dengan ramah seperti menyambut tamu. Pakai kalimat pendek. Beri dua pilihan dan jelaskan mana yang sesuai untuk pembaca."),
      main: {
        title: text("Tasting invitation", "Undangan cicip kopi"),
        turns: [
          [
            text("Write a short invitation for Saturday. We have three coffees, eight seats and a 9 am start.",
              "Buat undangan singkat untuk hari Sabtu. Ada tiga kopi dan delapan kursi. Acara mulai pukul 09.00."),
            text(
              "**For our regulars**\n\nYour usual table, three new coffees. Join us Saturday at 9 am. We have eight seats around the table.\n\n**For first-time guests**\n\nCan you pick your favorite coffee with your eyes closed? Taste three coffees with us this Saturday at 9 am. Just eight seats.\n\nI’d use the second invitation on a poster. The question gives someone walking by a reason to stop.",
              "**Untuk pelanggan tetap**\n\nMeja yang sama, tiga kopi baru. Mari berkumpul Sabtu pukul 09.00. Ada delapan kursi di meja kita.\n\n**Untuk tamu baru**\n\nBisa pilih kopi favorit tanpa melihat labelnya? Yuk, cicipi tiga kopi bersama kami Sabtu pukul 09.00. Tersedia delapan kursi.\n\nSaya pilih versi kedua untuk poster. Pertanyaan pembukanya bisa membuat orang yang lewat berhenti sejenak.",
            ),
          ],
          [
            text("Add a line for reservations.", "Tambahkan ajakan untuk memesan tempat."),
            text("**Save your seat.** Tell us your name at the counter and we’ll have a cup ready for you.",
              "**Pesan kursimu.** Titipkan namamu di kasir, lalu kami siapkan secangkir kopi untukmu."),
          ],
        ],
      },
    },
    {
      character: "bix", role: text("Photographer", "Fotografer"), section: studio,
      main: {
        title: text("Poster photo", "Foto untuk poster"),
        turns: [[
          text("Suggest a shot for the tasting poster.", "Beri ide foto untuk poster acara."),
          text("Photograph three cups from above. Leave space for the title.", "Foto tiga cangkir dari atas. Sisakan ruang untuk judul."),
        ]],
      },
    },
  ];
}
