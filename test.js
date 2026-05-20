const isInteger = (String) => /^-?\d+(\.\d+)?$/.test(String) && Number.isInteger(Number(String));

console.log(isInteger("1234"));