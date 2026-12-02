const { formatStudent } = require('../src/formatter');

/**
 * Escapes characters for Telegram MarkdownV2 formatting.
 * @param {string|number} text
 * @returns {string}
 */
function escape(text) {
  if (text === null || text === undefined) return '';
  return String(text).replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
}

/**
 * Formats data execution results into Telegram MarkdownV2 message text.
 * @param {Object} result
 * @returns {string}
 */
function formatResponse(result) {
  if (!result) {
    return '❌ No response available\\.';
  }

  if (result.lowConfidence) {
    return "❓ *Could not understand query*\n\nI'm not completely sure what you're asking\\. Please try rephrasing your academic query \\(e\\.g\\., _\"Who topped 3rd sem in ece\\-28?\"_ or _\"Average CPI of cse\\-26\"_\\)\\.";
  }

  switch (result.intent) {
    case 'UNSUPPORTED':
      return result.message || "🔒 *Query Restricted*\n\nI can only answer questions regarding academic records \\(e\\.g\\., student lookup, toppers, branch averages, result counts, or rosters\\)\\.";

    case 'LOOKUP_STUDENT': {
      if (result.notFound || !result.student) {
        return `❌ No student found with identifier: *${escape(result.identifier)}*`;
      }
      return formatStudent(result.student);
    }

    case 'TOP_SCORER': {
      const toppers = result.toppers || (result.topper ? [result.topper] : []);
      if (result.notFound || toppers.length === 0) {
        const semStr = result.semester ? ` in semester ${result.semester}` : '';
        return `❌ No student records found for batch *${escape(result.batch)}*${semStr}\\.`;
      }
      const metric = result.metric.toUpperCase();
      const semLine = result.semester ? `📌 Sem ${result.semester} ${metric}` : `📌 Metric: ${metric}`;
      const countStr = toppers.length > 1 ? `Top ${toppers.length}` : (result.position === 'lowest' ? 'Lowest' : 'Top');
      const title = result.position === 'lowest'
        ? `📉 *${countStr} Scorer${toppers.length > 1 ? 's' : ''} — ${escape(result.batch.toUpperCase())}*`
        : `🏆 *${countStr} Scorer${toppers.length > 1 ? 's' : ''} — ${escape(result.batch.toUpperCase())}*`;

      const lines = [title, semLine, ''];
      toppers.forEach((student, idx) => {
        const scoreVal = result.metric === 'spi' ? student[`spi_sem_${result.semester}`] : student.cpi_final;
        const scoreStr = scoreVal !== null && scoreVal !== undefined ? scoreVal.toFixed(2) : 'N/A';
        const prefix = toppers.length > 1 ? `*${idx + 1}\\.* ` : '';
        lines.push(
          `${prefix}👤 *${escape(student.name)}*`,
          `   🎓 Scholar No: \`${escape(student.scholar_no)}\``,
          `   🔬 Branch: ${escape(student.specialization || 'N/A')}`,
          `   📊 ${metric}: *${escape(scoreStr)}*`,
          ''
        );
      });
      return lines.join('\n').trim();
    }

    case 'AVERAGE_METRIC': {
      if (result.count === 0 || result.average === null) {
        return `❌ No records or scores found for batch *${escape(result.batch)}*\\.`;
      }
      const metric = result.metric.toUpperCase();
      const semLine = result.semester ? `📌 Semester ${result.semester}\n` : '';

      return [
        `📊 *Average ${metric} — ${escape(result.batch.toUpperCase())}*`,
        semLine.trim(),
        `📈 Average ${metric}: *${escape(result.average.toFixed(2))}*`,
        `👥 Computed across *${result.count}* student\\(s\\)`
      ].filter(Boolean).join('\n');
    }

    case 'RESULT_COUNT': {
      const { pass, fail, withheld, total } = result.counts;
      if (total === 0) {
        return `❌ No result records found for batch *${escape(result.batch)}* in semester ${result.semester}\\.`;
      }

      const lines = [
        `📋 *Result Breakdown — ${escape(result.batch.toUpperCase())}*`,
        `📌 Semester ${result.semester}`,
        ``,
        `✅ Passed: *${pass}*`,
        `❌ Failed: *${fail}*`
      ];

      if (withheld > 0) {
        lines.push(`⏳ Withheld: *${withheld}*`);
      }

      if (total > 0) {
        const passRate = ((pass / total) * 100).toFixed(1);
        lines.push(`📈 Pass Rate: *${escape(passRate)}%*`);
      }

      lines.push(``);
      lines.push(`👥 Total Students: *${total}*`);
      return lines.join('\n');
    }

    case 'BATCH_ROSTER': {
      if (result.count === 0) {
        return `❌ No students found in batch *${escape(result.batch)}*\\.`;
      }

      const displayList = result.students.slice(0, 5);
      const rows = displayList.map((s, idx) =>
        `${idx + 1}\\. \`${escape(s.scholar_no)}\` — ${escape(s.name)}`
      );

      const totalCount = result.total || result.count;
      const header = `👥 *Batch Roster — ${escape(result.batch.toUpperCase())}* \\(Showing first 5 of ${totalCount} students\\)\n`;
      const body = rows.join('\n');
      const footer = `\n\n_🔒 Student listings are restricted to at most 5 records per query to protect student privacy\\._`;

      return header + '\n' + body + footer;
    }

    case 'RANK': {
      if (result.notFound || !result.rankResult) {
        return `❌ Could not find rank for student *${escape(result.identifier)}* in batch *${escape(result.batch)}*\\.`;
      }
      const { rank, total, score, student } = result.rankResult;
      const metric = result.metric.toUpperCase();
      const semTag = result.semester ? ` \\(Sem ${result.semester}\\)` : '';

      return [
        `🏅 *Batch Ranking — ${escape(result.batch.toUpperCase())}*`,
        `👤 *${escape(student.name)}*`,
        `🎓 Scholar No: \`${escape(student.scholar_no)}\``,
        `🏆 Rank: *#${rank}* of *${total}* students`,
        `📊 ${metric}${semTag}: *${score !== null ? escape(score.toFixed(2)) : 'N/A'}*`
      ].join('\n');
    }

    case 'METRIC_COUNT': {
      if (result.total === 0) {
        return `❌ No records or scores found for batch *${escape(result.batch)}*\\.`;
      }
      const metric = result.metric.toUpperCase();
      const semLine = result.semester ? `📌 Semester ${result.semester}` : null;
      const condParts = [];
      if (result.min_score !== null && result.min_score !== undefined) {
        condParts.push(`${result.min_inclusive ? '≥' : '>'} ${result.min_score}`);
      }
      if (result.max_score !== null && result.max_score !== undefined) {
        condParts.push(`${result.max_inclusive ? '≤' : '<'} ${result.max_score}`);
      }
      const pct = ((result.matching / result.total) * 100).toFixed(1);

      return [
        `📊 *${metric} Threshold Count — ${escape(result.batch.toUpperCase())}*`,
        semLine,
        `🎯 Condition: *${escape(metric)} ${escape(condParts.join(' and '))}*`,
        `👥 Matching Students: *${result.matching}* of *${result.total}* \\(${escape(pct)}%\\)`
      ].filter(Boolean).join('\n');
    }

    default:
      return '❌ Unrecognized result format\\.';
  }
}

module.exports = {
  formatResponse,
  escape
};
