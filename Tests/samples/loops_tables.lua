local function sumRange(a, b)
  local total = 0
  for i = a, b do
    total = total + i
  end
  return total
end

local items = { 4, 8, 15, 16, 23, 42 }
local s = 0
for _, v in ipairs(items) do
  s = s + v
end
print(sumRange(1, 4))
print(s)
