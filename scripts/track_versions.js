// Rank only equivalent tracks within a search page. Keep provider ranking for
// all other results, and never mutate cached arrays or the tracks themselves.
var trackVersions = (function () {
  var preferExplicit = true;
  var suffix = /(?:\s*[(\[]\s*(explicit|clean)(?:\s+(?:version|edit))?\s*[)\]]|\s+[-\u2013\u2014]\s+(explicit|clean)(?:\s+(?:version|edit))?)\s*$/i;

  function configure(config) {
    var settings = (config && config.settings) || config || {};
    preferExplicit = settings.preferExplicit !== false;
  }

  function title(value) {
    var text = String(value || "").trim();
    return text.replace(suffix, "").trim() || text;
  }

  function label(value) {
    var match = suffix.exec(String(value || ""));
    return match ? (match[1] || match[2]).toLowerCase() : "";
  }

  function key(value) {
    return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
  }

  function preference(query) {
    return label(query) || (preferExplicit ? "explicit" : "clean");
  }

  function order(rows, query, describe) {
    if (!Array.isArray(rows) || rows.length < 2) return rows;
    var wanted = preference(query);
    var groups = Object.create(null);
    var result = rows.slice();
    rows.forEach(function (row, index) {
      if (!row || (row.item_type && row.item_type !== "track")) return;
      var track = describe ? describe(row) : row;
      if (!track || !track.name || !track.artists) return;
      var artist = key(track.artists);
      var name = key(title(track.name));
      if (!artist || !name) return;
      var id = JSON.stringify([artist, name]);
      var buckets = groups[id] || (groups[id] = []);
      var ms = Number(track.duration_ms || 0);
      var group = buckets.find(function (item) {
        return !ms || !item.min || (ms >= item.max - 5000 && ms <= item.min + 5000);
      });
      if (!group) {
        group = { min: ms, max: ms, slots: [], tracks: [] };
        buckets.push(group);
      }
      if (ms > 0) {
        group.min = Math.min(group.min || ms, ms);
        group.max = Math.max(group.max, ms);
      }
      var rating = track.explicit === true ? "explicit" : track.clean === true ? "clean" : label(track.name);
      var rank = rating === wanted ? 2 : wanted === "clean" && !rating ? 1 : 0;
      // A hard quality requirement takes precedence over a preference.
      if (track.qualityMismatch === true) rank -= 3;
      group.slots.push(index);
      group.tracks.push({ row: row, rank: rank, index: index });
    });
    Object.keys(groups).forEach(function (id) {
      groups[id].forEach(function (group) {
        if (group.slots.length < 2) return;
        group.tracks.sort(function (a, b) { return b.rank - a.rank || a.index - b.index; });
        group.slots.forEach(function (slot, i) { result[slot] = group.tracks[i].row; });
      });
    });
    return result;
  }

  return { configure: configure, title: title, preference: preference, order: order };
})();
