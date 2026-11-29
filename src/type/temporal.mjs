const datePattern = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/
const timePattern = /^([0-9]{4}-[0-9]{2}-[0-9]{2})T([01][0-9]|2[0-3]):([0-5][0-9])(?::([0-5][0-9])(?:\.([0-9]+))?)?(Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])$/

export function isDate(value) {
  const parts = typeof value === 'string' && datePattern.exec(value)
  if (!parts || parts[0] !== value) return false
  const [, y, m, d] = parts
  const year = Number(y)
  const month = Number(m)
  const day = Number(d)
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return day >= 1 && day <= days[month - 1]
}

export function isDateTime(value) {
  const parts = typeof value === 'string' && timePattern.exec(value)
  return Boolean(parts && parts[0] === value && isDate(parts[1]))
}

export function compareDateTimes(first, second) {
  const parts = value => {
    const [, date, hours, minutes, seconds = '00', fraction = '', zone] = timePattern.exec(value)
    return [Date.parse(date + 'T' + hours + ':' + minutes + ':' + seconds + zone), fraction.replace(/0+$/, '')]
  }
  const [left, leftFraction] = parts(first)
  const [right, rightFraction] = parts(second)
  return left - right || (leftFraction < rightFraction ? -1 : leftFraction > rightFraction ? 1 : 0)
}
