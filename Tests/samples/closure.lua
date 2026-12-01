local count = 0
local function bump(x)
  count = count + x
  return count
end
print(bump(1))
print(bump(2))
print(bump(3))
