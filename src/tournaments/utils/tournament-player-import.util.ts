import { BulkTournamentPlayerRowDto } from '../dto/create-tournament-player.dto';
import { Gender } from '@prisma/client';

export function normalizePlayerImportText(value?: string | null) {
  return typeof value === 'string' ? value.trim() : '';
}

export function normalizePlayerImportKey(value?: string | null) {
  return normalizePlayerImportText(value).toLocaleLowerCase('vi-VN');
}

export function normalizeTournamentPlayerGender(value?: string | null) {
  const raw = normalizePlayerImportText(value);
  if (!raw) return undefined;

  const normalized = raw
    .toLocaleLowerCase('vi-VN')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z]/g, '');

  if (normalized === 'male' || normalized === 'm' || normalized === 'nam') {
    return Gender.MALE;
  }
  if (normalized === 'female' || normalized === 'f' || normalized === 'nu') {
    return Gender.FEMALE;
  }
  if (normalized === 'other' || normalized === 'khac') {
    return Gender.OTHER;
  }
  if (
    normalized === 'prefernottosay' ||
    normalized === 'khongtietlo' ||
    normalized === 'khongmuontietlo'
  ) {
    return Gender.PREFER_NOT_TO_SAY;
  }

  return null;
}

export function nextTournamentPlayerCode(usedCodes: Set<string>) {
  let maxNumber = 0;
  for (const code of usedCodes) {
    const match = /^VDV(\d+)$/i.exec(code);
    if (!match) continue;
    maxNumber = Math.max(maxNumber, Number(match[1]));
  }

  let nextNumber = maxNumber + 1;
  let nextCode = `VDV${String(nextNumber).padStart(3, '0')}`;
  while (usedCodes.has(nextCode.toLocaleLowerCase('vi-VN'))) {
    nextNumber += 1;
    nextCode = `VDV${String(nextNumber).padStart(3, '0')}`;
  }
  usedCodes.add(nextCode.toLocaleLowerCase('vi-VN'));
  return nextCode;
}

export function validateBulkTournamentPlayerRows(
  rows: BulkTournamentPlayerRowDto[],
  existingPlayers: { code: string | null; name: string }[]
) {
  const existingCodeKeys = new Set(
    existingPlayers
      .map((player) => normalizePlayerImportKey(player.code))
      .filter(Boolean)
  );
  const existingNameKeys = new Set(
    existingPlayers
      .map((player) => normalizePlayerImportKey(player.name))
      .filter(Boolean)
  );
  const allCodeKeys = new Set(existingCodeKeys);
  const batchCodeKeys = new Set<string>();
  const batchNameKeys = new Set<string>();

  const previewRows = rows.map((row, index) => {
    const errors: string[] = [];
    const name = normalizePlayerImportText(row.name);
    const phone = normalizePlayerImportText(row.phone) || undefined;
    const inputCode = normalizePlayerImportText(row.code);
    const code = inputCode || nextTournamentPlayerCode(allCodeKeys);
    const codeKey = normalizePlayerImportKey(code);
    const nameKey = normalizePlayerImportKey(name);
    const gender = normalizeTournamentPlayerGender(row.gender);

    if (!name) {
      errors.push('Tên người chơi là bắt buộc');
    }
    if (gender === null) {
      errors.push('Giới tính không hợp lệ');
    }
    if (codeKey) {
      if (existingCodeKeys.has(codeKey)) {
        errors.push('Mã đã tồn tại trong giải đấu');
      }
      if (batchCodeKeys.has(codeKey)) {
        errors.push('Mã bị trùng trong danh sách import');
      }
      batchCodeKeys.add(codeKey);
      allCodeKeys.add(codeKey);
    }
    if (nameKey) {
      if (existingNameKeys.has(nameKey)) {
        errors.push('Tên đã tồn tại trong giải đấu');
      }
      if (batchNameKeys.has(nameKey)) {
        errors.push('Tên bị trùng trong danh sách import');
      }
      batchNameKeys.add(nameKey);
    }

    return {
      lineNumber: row.lineNumber ?? index + 1,
      code,
      name,
      gender: gender ?? undefined,
      phone,
      valid: errors.length === 0,
      errors,
    };
  });

  return {
    rows: previewRows,
    canCreate: previewRows.length > 0 && previewRows.every((row) => row.valid),
    total: previewRows.length,
    validCount: previewRows.filter((row) => row.valid).length,
    errorCount: previewRows.filter((row) => !row.valid).length,
  };
}
