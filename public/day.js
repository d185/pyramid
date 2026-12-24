/* Праздники и цитаты для главной страницы.
   Всё лежит на нашем сервере: блок не зависит от чужих служб. */
window.DAYS = {

  quotes: [
    { who: 'Marcus Aurelius', whoRu: 'Марк Аврелий',
      en: 'Nowhere can a man find a quieter retreat than in his own soul.',
      ru: 'Нигде человек не найдёт более тихого убежища, чем в собственной душе.',
      es: 'En ningún sitio halla el hombre retiro más tranquilo que en su alma.',
      fr: 'Nulle part l’homme ne trouve de retraite plus calme qu’en son âme.',
      de: 'Nirgends findet der Mensch stillere Zuflucht als in der eigenen Seele.' },
    { who: 'Lao Tzu', whoRu: 'Лао-цзы',
      en: 'Thirty spokes meet at the hub, but the use of the wheel is in the emptiness.',
      ru: 'Тридцать спиц сходятся в ступице, но польза колеса — в пустоте.',
      es: 'Treinta radios se unen en el cubo, pero la utilidad de la rueda está en el vacío.',
      fr: 'Trente rayons se joignent au moyeu, mais l’usage de la roue est dans le vide.',
      de: 'Dreißig Speichen treffen sich in der Nabe, doch der Nutzen des Rades liegt in der Leere.' },
    { who: 'Seneca', whoRu: 'Сенека',
      en: 'We suffer more in imagination than in reality.',
      ru: 'В воображении мы страдаем чаще, чем наяву.',
      es: 'Sufrimos más en la imaginación que en la realidad.',
      fr: 'Nous souffrons plus en imagination qu’en réalité.',
      de: 'Wir leiden mehr in der Einbildung als in Wirklichkeit.' },
    { who: 'Confucius', whoRu: 'Конфуций',
      en: 'It does not matter how slowly you go, so long as you do not stop.',
      ru: 'Неважно, как медленно ты идёшь, пока ты не останавливаешься.',
      es: 'No importa lo despacio que vayas mientras no te detengas.',
      fr: 'Peu importe la lenteur, pourvu que l’on ne s’arrête pas.',
      de: 'Es ist gleich, wie langsam du gehst, solange du nicht stehen bleibst.' },
    { who: 'Rumi', whoRu: 'Руми',
      en: 'Listen to the reed, how it tells its tale, lamenting its separations.',
      ru: 'Послушай флейту, о чём она рассказывает: она жалуется на разлуку.',
      es: 'Escucha la flauta de caña, cómo cuenta su historia y se queja de la separación.',
      fr: 'Écoute la flûte de roseau : elle raconte son histoire et se plaint de la séparation.',
      de: 'Hör auf die Rohrflöte, wie sie erzählt und über die Trennung klagt.' },
    { who: 'Henry David Thoreau', whoRu: 'Генри Дэвид Торо',
      en: 'The question is not what you look at, but what you see.',
      ru: 'Важно не то, на что ты смотришь, а то, что ты видишь.',
      es: 'No importa lo que miras, sino lo que ves.',
      fr: 'Ce qui compte n’est pas ce que l’on regarde, mais ce que l’on voit.',
      de: 'Es zählt nicht, worauf du schaust, sondern was du siehst.' },
    { who: 'Vincent van Gogh', whoRu: 'Винсент Ван Гог',
      en: 'Great things are done by a series of small things brought together.',
      ru: 'Большое складывается из множества малого, сведённого вместе.',
      es: 'Las grandes cosas se hacen de pequeñas cosas reunidas.',
      fr: 'Les grandes choses se font d’une suite de petites choses réunies.',
      de: 'Großes entsteht aus vielen kleinen Dingen, die zusammenkommen.' },
    { who: 'Anton Chekhov', whoRu: 'Антон Чехов',
      en: 'Brevity is the sister of talent.',
      ru: 'Краткость — сестра таланта.',
      es: 'La brevedad es hermana del talento.',
      fr: 'La brièveté est la sœur du talent.',
      de: 'Kürze ist die Schwester des Talents.' },
    { who: 'Marie Curie', whoRu: 'Мария Кюри',
      en: 'Nothing in life is to be feared, it is only to be understood.',
      ru: 'В жизни нет ничего, чего стоит бояться, есть лишь то, что надо понять.',
      es: 'Nada en la vida debe temerse, solo comprenderse.',
      fr: 'Rien dans la vie n’est à craindre, tout est à comprendre.',
      de: 'Nichts im Leben ist zu fürchten, es ist nur zu verstehen.' },
    { who: 'Albert Einstein', whoRu: 'Альберт Эйнштейн',
      en: 'The important thing is not to stop questioning.',
      ru: 'Главное — не переставать задавать вопросы.',
      es: 'Lo importante es no dejar de hacer preguntas.',
      fr: 'L’important est de ne jamais cesser de questionner.',
      de: 'Das Wichtigste ist, nicht aufzuhören zu fragen.' },
    { who: 'Simone Weil', whoRu: 'Симона Вейль',
      en: 'Attention is the rarest and purest form of generosity.',
      ru: 'Внимание — самая редкая и чистая форма щедрости.',
      es: 'La atención es la forma más rara y pura de generosidad.',
      fr: 'L’attention est la forme la plus rare et la plus pure de la générosité.',
      de: 'Aufmerksamkeit ist die seltenste und reinste Form der Großzügigkeit.' },
    { who: 'Rainer Maria Rilke', whoRu: 'Райнер Мария Рильке',
      en: 'Be patient toward all that is unsolved in your heart.',
      ru: 'Будьте терпеливы ко всему нерешённому в вашем сердце.',
      es: 'Ten paciencia con todo lo que aún no está resuelto en tu corazón.',
      fr: 'Soyez patient envers tout ce qui n’est pas résolu dans votre cœur.',
      de: 'Haben Sie Geduld mit allem Ungelösten in Ihrem Herzen.' }
  ],

  /* Дни рождения философов, литераторов, учёных и духовных учителей и памятные дни лежат
     помесячно в days/MM.json: {"день": {"h": [[en, ru, es, fr, de]], "b": [[en, ru, роль, год, 1 — женщина]]}}.
     Даты взяты со страниц Википедии на каждый день года. Год до нашей эры — со знаком минус. */
  roles: {
    ph: { en: 'philosopher', ru: 'философ', es: ['filósofo', 'filósofa'], fr: 'philosophe', de: ['Philosoph', 'Philosophin'] },
    wr: { en: 'writer', ru: ['писатель', 'писательница'], es: ['escritor', 'escritora'], fr: ['écrivain', 'écrivaine'], de: ['Schriftsteller', 'Schriftstellerin'] },
    po: { en: 'poet', ru: 'поэт', es: 'poeta', fr: 'poète', de: ['Dichter', 'Dichterin'] },
    sp: { en: 'spiritual teacher', ru: 'духовный учитель', es: ['maestro espiritual', 'maestra espiritual'], fr: 'guide spirituel', de: ['spiritueller Lehrer', 'spirituelle Lehrerin'] },
    sc: { en: 'scientist', ru: 'учёный', es: ['científico', 'científica'], fr: 'scientifique', de: ['Wissenschaftler', 'Wissenschaftlerin'] },
    co: { en: 'composer', ru: 'композитор', es: ['compositor', 'compositora'], fr: ['compositeur', 'compositrice'], de: ['Komponist', 'Komponistin'] },
    ar: { en: 'artist', ru: ['художник', 'художница'], es: 'artista', fr: 'artiste', de: ['Künstler', 'Künstlerin'] }
  },
  bc: { en: '{y} BC', ru: '{y} до н. э.', es: '{y} a. C.', fr: '{y} av. J.-C.', de: '{y} v. Chr.' },

  /* Запасной лёгкий повод, если сутки выдались пустыми */
  fun: [
    { en: 'A good day to say thank you', ru: 'Хороший день сказать спасибо', es: 'Buen día para dar las gracias', fr: 'Un bon jour pour dire merci', de: 'Ein guter Tag, danke zu sagen' },
    { en: 'Day of a long walk', ru: 'День долгой прогулки', es: 'Día de un paseo largo', fr: 'Jour d’une longue promenade', de: 'Tag des langen Spaziergangs' },
    { en: 'Day of quiet music', ru: 'День тихой музыки', es: 'Día de la música serena', fr: 'Jour de la musique calme', de: 'Tag der leisen Musik' },
    { en: 'Day to call someone first', ru: 'День позвонить первым', es: 'Día de llamar tú primero', fr: 'Jour d’appeler le premier', de: 'Tag, zuerst anzurufen' },
    { en: 'Day of an open window', ru: 'День открытого окна', es: 'Día de la ventana abierta', fr: 'Jour de la fenêtre ouverte', de: 'Tag des offenen Fensters' },
    { en: 'Day of five minutes of silence', ru: 'День пяти минут тишины', es: 'Día de cinco minutos de silencio', fr: 'Jour de cinq minutes de silence', de: 'Tag der fünf Minuten Stille' },
    { en: 'Day to look at the sky', ru: 'День посмотреть на небо', es: 'Día de mirar al cielo', fr: 'Jour de regarder le ciel', de: 'Tag, zum Himmel zu schauen' },
    { en: 'Day of the unread book', ru: 'День непрочитанной книги', es: 'Día del libro sin leer', fr: 'Jour du livre non lu', de: 'Tag des ungelesenen Buches' },
    { en: 'Day of a slow evening', ru: 'День медленного вечера', es: 'Día de una tarde lenta', fr: 'Jour d’une soirée lente', de: 'Tag des langsamen Abends' },
    { en: 'Day of an early morning', ru: 'День раннего утра', es: 'Día de la mañana temprana', fr: 'Jour du petit matin', de: 'Tag des frühen Morgens' }
  ],

  dayNumber: function (d) {
    return Math.floor((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())
      - Date.UTC(d.getFullYear(), 0, 0)) / 86400000);
  },

  key: function (d) {
    return String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  },

  /* загрузить месяцы, в которые попадают сегодня и завтра; вызывает draw, когда они пришли */
  months: {},
  load: function (date, draw) {
    var self = this, tomorrow = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
    [date, tomorrow].forEach(function (d) {
      var m = self.key(d).slice(0, 2);
      if (self.months[m]) return;
      self.months[m] = {};                                   // второй раз не просим
      fetch('days/' + m + '.json').then(function (r) { return r.json(); })
        .then(function (j) { self.months[m] = j; draw(); }, function () { delete self.months[m]; });
    });
  },

  /* Только то, что приходится на сегодня и ближайшие сутки.
     Праздники и дни рождения вперемешку, без пометок. */
  pick: function (date, lang) {
    var self = this, out = [], order = ['en', 'ru', 'es', 'fr', 'de'].indexOf(lang);
    var word = function (x, f) { return Array.isArray(x) ? x[f ? 1 : 0] : x; };
    [date, new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1)].forEach(function (d) {
      var k = self.key(d), e = (self.months[k.slice(0, 2)] || {})[k.slice(3)];
      if (!e) return;
      e.h.forEach(function (h) { out.push({ text: h[order] || h[0] }); });
      e.b.forEach(function (b) {
        var y = b[3] < 0 ? (self.bc[lang] || self.bc.en).replace('{y}', -b[3]) : b[3];
        out.push({ text: (lang === 'ru' ? b[1] : b[0]) + ' · ' + word(self.roles[b[2]][lang] || self.roles[b[2]].en, b[4]) + ', ' + y });
      });
    });
    // список ещё не пришёл или сети нет — остаётся лёгкий повод дня
    if (out.length < 2) {
      var f = this.fun[this.dayNumber(date) % this.fun.length];
      out.push({ text: f[lang] || f.en });
    }
    return out.slice(0, 6);
  },

  twoQuotes: function (date, lang) {
    var day = this.dayNumber(date);
    var n = this.quotes.length;
    var a = this.quotes[(day * 2) % n], b = this.quotes[(day * 2 + 1) % n];
    return [
      { text: a[lang] || a.en, who: lang === 'ru' ? a.whoRu : a.who },
      { text: b[lang] || b.en, who: lang === 'ru' ? b.whoRu : b.who }
    ];
  }
};
